# Preparação do piloto

Em 22/10/2026, a migration 010 foi aplicada no Supabase e as duas variáveis abaixo foram cadastradas como Secret em Production no projeto `amplytecnologia-3734/cardap-io`. A troca das credenciais antigas expostas ainda não foi concluída. Conferir o commit/deployment ativo antes de considerar o código publicado.

## Ordem de publicação

1. Aplicar `supabase/migrations/010_pilot_rate_limits.sql` no projeto de produção.
2. Configurar `RATE_LIMIT_HASH_KEY` e `LOG_HASH_KEY` no ambiente Production da Vercel. Usar valores aleatórios diferentes, com pelo menos 32 caracteres; nunca usar prefixo `NEXT_PUBLIC_`, versionar ou imprimir os valores.
3. Publicar o código e verificar a criação de sessão, pedido e comentário em um restaurante de teste.
4. Concluir a rotação das credenciais expostas, atualizando todos os consumidores antes de revogar as antigas. A presença de uma chave no `.env.local` não comprova a revogação da anterior.

Sem a migration ou a configuração do limitador, as escritas protegidas retornam 503. Não publicar o código antes das etapas 1 e 2. Reutilizar uma sessão válida continua funcionando sem consumir a cota de novas sessões.

## Pedidos para retirada e entrega

1. Aplicar `supabase/migrations/011_online_orders.sql` no projeto de produção **antes** de publicar o código destes pedidos. O código novo lê colunas e tabelas criadas pela 011 (`fulfillment`, `delivery_zones`, `order_addresses`) e falha sem elas.
2. Publicar o código e testar um pedido de mesa, um de retirada e um de entrega em um restaurante de teste.
3. Depois que existirem pedidos online, a 011 não pode ser revertida sem perder dados (pedidos sem mesa, endereços): corrigir apenas para frente, com uma nova migration.

Quando retirada ou entrega estiverem ligadas nas configurações, o link do cardápio e qualquer QR **sem** `?mesa=` abrem o fluxo de retirada/entrega, sem escolha de mesa. Os QR das mesas precisam incluir `?mesa=N` (os gerados em "QR das mesas" já incluem); conferir QR impressos ou links antigos antes de ligar os pedidos online.

## Limites compartilhados

O Postgres conta tentativas de forma atômica em janelas fixas de dez minutos, separadas por restaurante:

| Ação               | Escopo             | Tentativas por janela |
| ------------------ | ------------------ | --------------------- |
| Criar sessão       | Endereço de origem | 60                    |
| Enviar pedido      | Endereço de origem | 120                   |
| Enviar pedido      | Mesa               | 12                    |
| Curtir ou comentar | Endereço de origem | 120                   |
| Curtir ou comentar | Sessão             | 30                    |

As duas cotas de cada ação são cumulativas. Tentativas inválidas após a validação inicial e reenvios também podem consumir cota. A idempotência do pedido permanece no RPC. Ao exceder a cota, a API retorna 429 com `Retry-After`; indisponibilidade do controle retorna 503, sem liberar a escrita. As regras anteriores por sessão continuam valendo.

Na Vercel, somente `x-vercel-forwarded-for` é usado como origem confiável; em outro host, todas as origens compartilham uma identidade de fallback por restaurante. Ver [documentação oficial de cabeçalhos da Vercel](https://vercel.com/docs/headers/request-headers). O endereço e o token são transformados por HMAC antes de chegar à tabela; nenhum dos dois é gravado nela. A chave inclui restaurante e ação para evitar correlação entre estabelecimentos.

A função é acessível somente pelo servidor (`service_role`); RLS e revogação bloqueiam clientes públicos. A limpeza oportunista remove no máximo 100 contadores vencidos há mais de uma hora por chamada. Sem tráfego, contadores antigos permanecem até uma próxima chamada. Isso não substitui um WAF nem protege todas as rotas contra ataques volumétricos. Clientes no mesmo Wi-Fi compartilham a cota de origem; validar os limites durante o piloto antes de ampliar o tráfego.

## Vídeos e capas

Ao escolher um vídeo na gestão, o navegador gera uma capa JPEG e a envia junto ao cadastro. Isso vale para novos uploads; não preenche automaticamente capas de vídeos antigos. O navegador precisa conseguir decodificar o arquivo. A compressão abaixo é uma ferramenta local de preparação, não uma conversão automática no upload.

Preparar vídeos antes de cadastrar:

```powershell
# Uma vez, se FFmpeg não estiver no PATH nem configurado em FFMPEG_PATH:
npm install --prefix .tools/ffmpeg --no-save --package-lock=false ffmpeg-static@5.3.0

npm run prepare:media -- "C:\caminho\originais" "C:\caminho\exportacao-nova"
```

A pasta de saída precisa ser nova. Cada `produto-XX` recebe `video.mp4` e `capa.jpg`. O processo mantém os originais, limita o vídeo aos primeiros 45 segundos, ajusta a imagem para caber em 720 × 1280, exporta H.264/AAC e antecipa os metadados para iniciar a reprodução mais cedo. A ordem numérica segue a enumeração dos arquivos: conferir o conteúdo antes de associá-lo a um prato. Uma falha pode deixar uma exportação parcial; usar outra pasta para tentar novamente.

Revisar imagem, áudio e duração antes de enviar. Nenhum vídeo real do restaurante foi convertido como parte dos testes automatizados; o teste usa um clipe sintético.

## Verificação

```powershell
npm run test:database
npm run test:observability
npm run test:media
npm run test:foundation
npm run test:online
npm run test:photos
npm run test:crm
npm run lint
npm run typecheck
npm run build -- --webpack
```

O teste de mídia requer FFmpeg e Chrome local, gera um clipe temporário, confere compressão/capa e testa a geração de capa no navegador. Não usa dados reais de clientes.

Validação de 22/10/2026: 45 verificações de banco, 11 testes de observabilidade/limites e um teste de mídia passaram; TypeScript, ESLint e build de produção com webpack passaram. Dois testes integrados contra o Supabase também passaram: interações/moderação/isolamento e ingredientes/adicionais/pedido/métricas de fotos. Esses testes criaram e limparam dados isolados. Para executar o build local em outra porta, definir `NEXT_PUBLIC_APP_URL` tanto no build quanto no start, porque essa variável é incorporada na compilação. A primeira tentativa em 3102 usando o build de outra origem foi corretamente recusada com 403; a repetição com a origem alinhada passou.

Antes de receber público: testar dois restaurantes e mesas diferentes, conferir destino do QR, abrir o cardápio em outro navegador, enviar um pedido com opcionais, acompanhar até entregue, testar curtidas/comentários e sua moderação, verificar fotos/vídeos e métricas. Um piloto assistido não equivale a prontidão para escala; SMTP/domínio, alertas, recuperação de backup e retenção de dados ainda precisam de decisão e validação operacional.

Implantação do CRM (subprojeto H): aplicar `supabase/migrations/012_crm.sql` no Supabase hospedado antes de publicar o código da aba Clientes. O teste hospedado `tests/crm-live.spec.ts` só deve rodar com autorização e depois dessa migration.

## Teste manual do app do motoboy (Android)

Pendente: preencher num Android real antes de copiar o APK para `public/downloads/fomeplay-entregador.apk`. O build é gerado conforme `entregador-app/README.md`.

- Modelo do aparelho: ______________________
- Versão do Android: ______________________
- Data do teste: ______________________
- Plano do restaurante: Profissional (com rastreio) / Essencial (sem rastreio)

Roteiro:

1. [ ] Instalar o APK ("permitir apps desta fonte") e abrir o app.
2. [ ] Gerar o código na gestão (Entregas, Entregadores) e parear digitando os 6 números.
3. [ ] Parear também lendo o QR (aparelho/restaurante de teste).
4. [ ] Despachar um pedido; em até 20 s ele aparece em "Minhas entregas".
5. [ ] Tocar em "Saí": aparece a tela explicando a localização, depois o pedido do Android; escolher "Permitir o tempo todo".
6. [ ] A notificação fixa "Fome Play: entrega em andamento" aparece.
7. [ ] Rota de 15 minutos com a tela apagada e o Waze aberto. Resultado: ______________________
8. [ ] Na gestão (Entregas, Ao vivo) a trilha cobre a rota inteira, sem buracos longos. Captura da trilha anexada: ______________________
9. [ ] Modo avião por 2 minutos durante a rota: os pontos acumulados sobem ao voltar a internet.
10. [ ] "Entreguei" no último pedido: a notificação some e a posição para de aparecer ao cliente.
11. [ ] Negar "o tempo todo" numa segunda saída (antes, revogar a permissão de localização do app nas configurações do Android, senão o aparelho reaproveita a permissão já dada): o app avisa que só envia com o app aberto.
12. [ ] Revogar o celular na gestão: o app volta para a tela de parear.

Observações: ______________________

## Publicação do módulo Entregadores (subprojeto P)

Ordem:

1. **Aplicar `supabase/migrations/023_couriers.sql` no Supabase de produção ANTES de publicar o código.** O código novo do quadro de pedidos e do acompanhamento do cliente seleciona `run_id` e embute `delivery_runs`, que só existem após a 023; sem ela, o quadro e o acompanhamento de pedidos quebram.
2. Configurar na Vercel: `CRON_SECRET` (segredo longo e aleatório, usado pelo cron diário de limpeza), `NEXT_PUBLIC_MAP_TILES_URL` e `NEXT_PUBLIC_MAP_TILES_ATTRIBUTION` (provedor de mapas com termos que permitam o uso; sem isso o mapa não carrega). `NEXT_PUBLIC_*` entram no build: refazer o deploy depois de definir.
3. Publicar o site; testar despacho e o link `/e` num celular.
4. Gerar o APK, concluir o teste manual acima no Android real e só então publicar o link em `/entregador`.
5. Conta Google Play e declaração de uso de localização em segundo plano (pode correr em paralelo): justificar que a localização é coletada só durante a entrega em andamento, com notificação fixa visível, para que o restaurante e o cliente acompanhem a entrega; anexar o vídeo da tela de aviso e do pedido de permissão "o tempo todo". O texto de privacidade do restaurante já descreve a coleta.

## Publicação da integração iFood / 99Food (subprojeto Q)

Ordem:

1. **Aplicar `supabase/migrations/024_marketplaces.sql` no Supabase de produção ANTES de publicar o código.** O quadro e o Financeiro passam a usar `channel` e as tabelas `marketplace_*`.
2. Publicar o site (deploy). Configurar na Vercel `IFOOD_CLIENT_ID`, `IFOOD_CLIENT_SECRET`, `IFOOD_API_URL` e, quando a 99 liberar, `FOOD99_APP_ID`, `FOOD99_APP_SECRET`, `FOOD99_API_URL`. O `CRON_SECRET` já existe (Entregadores).
3. **Criar o segredo no Vault do Supabase**, com o mesmo valor do `CRON_SECRET`: habilitar `pg_cron` e `pg_net` e rodar `select vault.create_secret('<valor-do-CRON_SECRET>', 'cron_secret');` no editor SQL (o valor não deve ficar salvo em arquivo; apagar a consulta do editor depois de rodar, porque o Supabase guarda as consultas). Na Vercel o `CRON_SECRET` é Sensitive e o valor não aparece de novo: nesse caso, gerar um novo (`openssl rand -hex 32`), salvá-lo no `CRON_SECRET`, fazer o Redeploy (a limpeza diária dos entregadores passa a usar o novo) e usar o mesmo valor no Vault. Se o Vault responder `duplicate key ... secrets_name_idx`, o segredo já existe: trocar o valor com `select vault.update_secret((select id from vault.secrets where name = 'cron_secret'), '<valor>');`.
4. **Aplicar `supabase/migrations/025_marketplaces_cron.sql`** à mão (agenda a chamada a cada 1 minuto em `/api/cron/marketplaces-reconcile`; pode ser rodada de novo, pois remove o agendamento anterior). Ela não entra nos testes automáticos.
5. **Conferir que o cron autentica**: dois ou três minutos depois da 025 (e do Redeploy, se o `CRON_SECRET` mudou), rodar no editor SQL `select status_code, error_msg, created from net._http_response order by created desc limit 5` (o horário vem em UTC). As linhas mais recentes devem mostrar `200`. Se aparecer `401`, o segredo do Vault não é igual ao `CRON_SECRET` da Vercel: corrigir o segredo (sem salvá-lo em arquivo) e conferir de novo. `status_code` vazio com `error_msg` preenchido é falha de rede ou de tempo. Conferido em 22/12/2026: `200` a cada minuto desde 12:28.
6. Vincular uma loja de teste (Configurações, plano Profissional) e conferir o pedido no quadro.
7. **Conectar iFood** (o dono liga a loja sozinho): aplicar no Supabase `supabase/migrations/027_marketplace_connect.sql`, `028_ifood_connect_polling.sql` e `029_marketplaces_poll_cron.sql` (o polling a cada 30 segundos, porque o app distribuído não tem webhook). Depois, configurar na Vercel `IFOOD_CONNECT_CLIENT_ID` e `IFOOD_CONNECT_CLIENT_SECRET`, as chaves do app distribuído, e fazer o Redeploy. A ordem e os cuidados estão em `docs/homologacao-ifood.md`, seção "Conectar iFood".
7. **Aplicar `supabase/migrations/026_ifood_homologation.sql`** à mão (detalhes em "Migração 026", abaixo).

O quadro aberto também confirma e sincroniza os pedidos do próprio restaurante (aceite automático, envio das ações à plataforma e conferência), então a confirmação não depende só do cron do Supabase. O webhook também envia na hora a confirmação de um pedido novo aceito automaticamente.

**Antes de liberar para um segundo restaurante: exigir prova de que a loja é do restaurante (CNPJ ou código do portal).** Hoje basta a loja estar autorizada para o app no iFood; no piloto só a loja do próprio restaurante é vinculada.

**Também antes do segundo restaurante: o token do iFood precisa enxergar a loja nova.** O token só inclui as lojas que já tinham autorizado o app quando foi emitido, e cada instância do servidor guarda o seu até expirar. Com uma loja já vinculada, a instância do cron (chamada todo minuto) pode passar horas sem enxergar a loja nova, e as chamadas para essa loja falham ali. Guardar um token só, compartilhado entre as instâncias, e pedir outro quando uma loja nova for vinculada. Na primeira loja isso não pesa, desde que nada peça token entre o Redeploy com as chaves novas e a aprovação da loja (roteiro em `docs/homologacao-ifood.md`, "Depois do resultado").

O 99Food aparece como "em breve" até a 99 liberar a documentação de parceiro e o sandbox.

### Migração 026 (homologação iFood)

O teste de 22/12/2026 na loja de teste (pedido #8634, entrega própria) mostrou que o "Marcar pronto" não avisava o iFood. A 026 corrige isso e acrescenta o que os critérios de homologação pedem. Pode ser aplicada antes ou depois do deploy: o código novo funciona sem ela, só sem os itens abaixo. Rodar o arquivo inteiro no editor SQL do Supabase de produção (pode ser rodado de novo) e conferir: `select count(*) from information_schema.columns where table_name='orders' and column_name in ('external_info','delivery_code_required')` deve dar `2`.

- **Pronto avisa o iFood também na entrega própria**: `readyToPickup` sai antes do `dispatch`, como pede a documentação.
- **Dados na tela e na comanda**: bandeira do cartão, troco calculado só sobre a parte em dinheiro, CPF/CNPJ quando o cliente pede nota, código de coleta, observações da entrega e do pedido, e quem paga cada desconto (iFood ou Loja). Ficam em `orders.external_info`, só esses campos (nunca o payload inteiro); apagar o cliente no CRM limpa.
- **Código de entrega** (entrega própria): o iFood manda `DELIVERY_DROP_CODE_REQUESTED` logo depois de confirmar o pedido. Para concluir, o entregador (no app) ou a equipe (no quadro, ao marcar entregue) digita o código de 4 a 8 dígitos que o cliente informa. Por padrão, o código são os 4 últimos dígitos do telefone cadastrado do cliente, que pode trocá-lo no app. O código é conferido em `verifyDeliveryCode` e, se estiver certo, o iFood conclui o pedido. Código errado não conclui: o quadro e o app mostram "Código de entrega incorreto" e deixam digitar de novo. Na loja de teste, o iFood respondeu **400** ao código errado (a documentação fala em 422; os dois contam como errado), e um 200 com `valid` ou `success` falso também conta. Pedido de teste com código não informado é concluído sozinho pelo iFood em cerca de 40 minutos. Sem a 026, o código não é pedido.
- **Confirmação dos eventos (ack)**: o webhook e a conferência confirmam no iFood todo evento tratado; um evento que ainda espera (por exemplo, chegou antes do pedido) fica para a próxima conferência.
- **Token**: renovado só quando vence, sem renovação antecipada.

### Antes de ligar em produção (homologação iFood)

- [x] Adaptador conferido em 22/12/2026 com a documentação oficial (portal do desenvolvedor, logado): autenticação `client_credentials`, detalhes do pedido, ações (`confirm`, `startPreparation`, `readyToPickup`, `dispatch` com `{"deliveredBy":"MERCHANT"}`, `cancellationReasons` → `{reasons:[{code,description}]}`, `requestCancellation` com `{"reason":"<texto do motivo>","cancellationCode":"<código>"}`, como na referência da API; o exemplo do guia, só com `reason`, é recusado pela API com 400 "Field 'cancellationCode' is required"), eventos, assinatura `X-IFood-Signature` (HMAC-SHA256 do corpo com o client secret; o exemplo da documentação está nos testes) e presença. O webhook responde **202** a tudo que aceita, inclusive o `KEEPALIVE` de 30 em 30 s: qualquer outro código deixa a loja **offline** no iFood. Assinatura inválida = 401.
- [ ] O webhook e a conferência exportam `maxDuration = 60` (a conferência para de começar trabalho aos 45 s; o `pg_net` espera 55 s). Conferir no ambiente de testes que o plano da Vercel aceita 60 s e que o tempo real fica abaixo disso.
- [ ] **Cancelamento pela loja**: depois do "OK" do iFood ao `requestCancellation`, o pedido fica aberto como "Cancelamento solicitado" até o evento `CAN` (cancelado) ou `CARF` (o iFood recusou o *nosso* pedido; o quadro avisa "O iFood recusou o cancelamento"). Isso está na documentação. `CAR` ("você ou o cliente solicitou") não tem resposta pela API e é só registrado. Nada é cancelado aqui sem resposta da plataforma: se nem `CAN` nem `CARF` chegarem em 15 minutos, o cartão e um aviso do quadro mostram "Sem resposta do iFood há 15 min — confira no portal", com "Foi cancelado" (cancela com a pessoa da equipe registrada) e "Seguir com o pedido" (limpa o pedido de cancelamento, com registro no histórico). Um `CARF` que chega antes de o nosso pedido ser gravado fica guardado (oculto) e o pedido de cancelamento que chegar em seguida, em até 5 minutos, termina como recusado.
- [ ] **Cancelamento pedido pelo cliente** (Plataforma de negociação): chega como `HANDSHAKE_DISPUTE` (HSD). Quando é cancelamento total, o cartão mostra "Cliente pediu para cancelar … Responda até HH:MM" com Aceitar (`POST /disputes/{id}/accept`, com o primeiro motivo de `acceptCancellationReasons`) e Recusar (`/reject`, motivo `UNKNOWN_ISSUE`). Sem resposta até o prazo, o iFood aplica o `timeoutAction` (muitas vezes cancela e reembolsa). Cancelamento parcial, reembolso e mais tempo não aparecem com botões: o cartão não muda e a loja responde no portal do iFood. `HANDSHAKE_SETTLEMENT` (HSS) fecha o pedido do cliente. Conferir no teste de homologação um HSD de cancelamento total.
- [ ] **Pedidos estranhos não são descartados**: total zero ou negativo vira 1 centavo com "Total na plataforma: R$ …" no primeiro item; quantidade fracionada é arredondada para cima com "Qtd. original: …" no item. Conferir no sandbox um pedido por peso e um pedido com cupom de 100%.
- [x] Telefone do cliente iFood: guardado como "número ID: localizador"; o app do entregador liga só para o número (0800 sem +55, sem WhatsApp) e mostra o localizador à parte. Formato real conferido na loja de teste em 22/12/2026: o quadro mostra "0800 705 3040 ID: 63194433".
- [ ] `createMarketplaceDb` nunca foi exercitado contra um PostgREST real. Fazer um teste de fumaça em staging: vincular e desvincular a loja, receber um webhook e rodar a conferência (reconcile). Em 21 e 22/12/2026, já em produção com a loja de teste, funcionaram: vincular a loja, receber os webhooks e a conferência (o #297 foi concluído pelo polling). Falta testar desvincular.
- [x] Depois da 026, repetir na loja de teste um pedido completo de entrega própria (confirmar → preparo → pronto → despachar → concluir com o código de entrega) e um cancelamento, e conferir nos Logs de Eventos do portal que todos os eventos foram confirmados (ack). Feito em 22/12/2026 com o #298 (entrega própria) e o #299 (cancelamento); os resultados estão no fim de [homologacao-ifood.md](homologacao-ifood.md). O código de entrega do pedido de teste não era conhecido, e o iFood concluiu o #298 sozinho uns 20 minutos depois do despacho. O teste também achou e corrigiu três problemas: o cancelamento sem `cancellationCode`, o código errado respondido com 400 e a mensagem de pedido desatualizado.
- [ ] Rodar o roteiro oficial de homologação do iFood com a loja de teste: passo a passo em [homologacao-ifood.md](homologacao-ifood.md). Só o dono do app no portal pode iniciar.

## Publicação do Pix automático (subprojeto S)

O código pode ir ao ar antes de tudo isto: sem as chaves e sem a 030, nada muda e o Pix com chave fixa continua igual. Desenho: `docs/superpowers/specs/2026-12-23-s-pix-automatico-design.md`.

1. **Aplicar `supabase/migrations/030_pix_automatico.sql` no Supabase de produção** (SQL Editor, depois da 029; pode ser rodada de novo até a 031 entrar: depois dela, para com um erro e não muda nada). Conferir: `select count(*) from information_schema.tables where table_name in ('payment_connections','payment_connect_states','order_payments')` deve dar `3`.
2. **Criar a aplicação "Fome Play" no Mercado Pago** (Integrações), na conta de quem responde pelo Fome Play. Só essa pessoa entra e aceita os termos. Feito em 23/12/2026; para conferir ou refazer, no menu lateral da aplicação:
   - Configurações da aplicação: **Checkout Transparente** com a **API de Orders**; em "Configuração avançada", a URL de redirecionamento, exatamente `https://fomeplay.com.br/api/payments/mercadopago/callback`, o fluxo com **PKCE** em "Sim" e as três permissões (leitura, acesso offline e escrita);
   - Configuração de webhooks, uma vez em **Teste** e outra em **Produção**: a URL `https://fomeplay.com.br/api/payments/mercadopago/webhook` e só o evento **Order (Mercado Pago)**. A assinatura secreta fica nessa mesma tela, escondida;
   - a aba Produção só abre depois de ativada, com o setor (Bares / Restaurantes), o site e o aceite dos termos.
3. **Configurar na Vercel** `MERCADOPAGO_CLIENT_SECRET` (em Credenciais, Produção) e `MERCADOPAGO_WEBHOOK_SECRET` (a assinatura secreta do passo 2, na aba Produção), como Sensitive, e fazer o Redeploy. O número da aplicação e o restaurante de teste (Brasa Burger) já estão no código: `MERCADOPAGO_CLIENT_ID` e `MERCADOPAGO_TEST_RESTAURANT` só servem para trocar um deles. Trocar o Client Secret depois obriga todos os restaurantes a conectar de novo, porque é ele que lacra os tokens no banco. "Redefinir assinatura secreta" no Mercado Pago pede a mesma troca na Vercel: até lá os avisos são recusados e só a conferência periódica confirma os pedidos.
   Para conferir, abrir `https://fomeplay.com.br/api/payments/mercadopago/setup` (a resposta vale por um minuto). O certo é `{"faltam":[],"mercado_pago":"aceito","migracao_030":true,"migracao_031":true}`:
   - `faltam` traz só os nomes das variáveis vazias, ou com espaço, aspas ou o texto do exemplo;
   - `mercado_pago` diz se ele aceita o Client Secret: `invalid_client` é o segredo errado; a assinatura secreta só se confere com "Simular notificação", na tela de webhooks, que deve responder `200`;
   - `migracao_030` e `migracao_031` dizem se já estão no banco. Enquanto faltar um segredo ou a 030, o botão **Conectar Mercado Pago** não aparece para ninguém.
4. **Testar no Brasa Burger**, o cardápio de demonstração, antes de qualquer restaurante. A cobrança é de verdade:
   - a conta do Mercado Pago que vai receber precisa de uma chave Pix cadastrada e de um pouco de saldo: a taxa sai na hora e a devolução é do valor cheio;
   - em Configurações, "Pix e cartão pelo cardápio", **Conectar Mercado Pago**. Ele usa a conta que já estiver aberta no navegador. Se voltar sem conectar, o aviso no alto de Configurações diz por quê;
   - pedir para retirada o item mais barato e pagar pelo app de outro banco. **Só pagar se a tela do pedido disser que o pagamento é confirmado sozinho.** Se ela pedir o comprovante, o Mercado Pago não gerou o Pix, e o código na tela é o da chave fixa desse cardápio;
   - conferir que o pedido sai sozinho de "Aguardando pagamento", toca e entra em "Recebido", e que "Cancelar e devolver o Pix" devolve;
   - se o Pix não for gerado, o motivo aparece em Configurações, "Pix e cartão pelo cardápio", com o código do Mercado Pago. `PA_UNAUTHORIZED_RESULT_FROM_POLICIES`: ele não liberou a conta para a API de Orders, e só o suporte dele resolve;
   - responder às três dúvidas do desenho ("A confirmar no teste"): a API de Orders aceita a conta conectada; o aviso da conta conectada chega (nos logs da Vercel, `POST /api/payments/mercadopago/webhook` com `200`); o e-mail técnico do pagador é aceito;
   - **cancelar os pedidos pagos e só depois desconectar:** sem a conta, o dinheiro não volta por aqui. Enquanto ela estiver ligada, quem pedir por esse cardápio paga de verdade.

   A conta de teste do Mercado Pago (em Credenciais, **Teste**, "Conta de teste") também conecta, só nesse restaurante, mas não dá para contar com ela: há relatos de que ele autoriza a conta e depois recusa a cobrança (`invalid_users_involved`), porque a aplicação é de uma conta de verdade.
5. **Primeiro restaurante real:** o dono cadastra uma chave Pix na conta do Mercado Pago (sem ela o código não é gerado) e clica em **Conectar Mercado Pago**. Fazer um pedido barato, pagar, conferir o valor no extrato do Mercado Pago e devolver.

**Se algo der errado:** "Desconectar", em Configurações, volta na hora para a chave fixa (só não deixa enquanto houver Pix em aberto: se os pedidos não param de chegar, pause-os antes). Para desligar em todos de uma vez, apagar `MERCADOPAGO_WEBHOOK_SECRET` na Vercel e fazer o Redeploy: os pedidos novos passam na hora para a chave fixa, e para religar basta colar a mesma assinatura (a do passo 3). Não apagar o Client Secret: se ele voltar diferente, todos os restaurantes precisam conectar de novo. Restaurante sem chave fixa precisa se desconectar, senão o pedido dele espera 30 minutos e é cancelado. Sem as chaves o sistema também não confere nem devolve os Pix que estavam em aberto: esses se resolvem no app do Mercado Pago.

**No dia a dia:** quando o quadro avisar que o Mercado Pago foi desconectado (senha trocada, aplicação removida), o dono reconecta em Configurações. Desconectar no Fome Play não apaga a permissão dentro do Mercado Pago: o dono a remove por lá, se quiser.

## Publicação do cartão pelo cardápio (subprojeto T)

Usa a mesma conta conectada, as mesmas chaves e o mesmo aviso do Pix automático, então vem depois dele. O código pode ir ao ar antes: sem a 031, nada muda. Com ela, o cartão só aparece no cardápio de quem tem a conta conectada, o plano Profissional e **ligou** a opção. O cliente paga na página do Mercado Pago e volta para o pedido: o Fome Play não recebe os dados do cartão. Desenho: `docs/superpowers/specs/2026-12-23-t-cartao-online-design.md`.

1. **Aplicar `supabase/migrations/031_cartao_online.sql` no Supabase de produção** (SQL Editor, depois da 030; pode ser rodada de novo). Conferir: `select count(*) from information_schema.columns where (table_name,column_name) in (('payment_connections','card_enabled'),('order_payments','past_ids'),('restaurant_finance_settings','online_card_fee_percent'))` deve dar `3`.
2. **Testar no mesmo restaurante e com a mesma conta do passo 4 do Pix.** A cobrança também é de verdade:
   - em Configurações, "Pix e cartão pelo cardápio", ligar **Aceitar cartão de crédito pelo cardápio**;
   - fazer o pedido mais barato numa janela anônima, sem login no Mercado Pago, com um e-mail que não seja o da conta que recebe;
   - conferir que o pedido pago volta para a tela do pedido e entra sozinho em "Recebido", e que "Cancelar e devolver o pagamento" devolve. Na fatura, o estorno aparece no prazo do banco do cartão;
   - responder às duas dúvidas do desenho. A aplicação, criada como Checkout Transparente, pode abrir essa página? Se a tela disser "Não deu para abrir o pagamento", ler o código em Configurações, trocar o produto da aplicação para Checkout Pro com a API de Orders e tentar de novo. O cartão sai aprovado ou recusado na hora? Se ficar em análise, o pedido espera e entra sozinho quando for aprovado.
3. **Primeiro restaurante real:** o dono confere no app do Mercado Pago a taxa do cartão e o prazo para receber, escreve a taxa em Configurações, "Taxas de cartão e Pix" (é dela que o financeiro calcula quanto sobra), e só então liga o cartão. Fazer um pedido barato, pagar, conferir o extrato e devolver.

**Antes de ligar o cartão em cada restaurante (o de teste também):** recarregar a página em todo aparelho da equipe que ficou aberto desde antes desta versão: quadro de pedidos, computador da cozinha (impressão automática) e tela do entregador. A tela antiga não conhece o cartão. Quando o pedido pago entra, o painel para com "Não foi possível carregar agora", o cupom não sai e o entregador lê "Pagamento: no local" num pedido já pago. Recarregada uma vez, não precisa de novo.

**Débito:** pela internet, o Mercado Pago só aceita o cartão de débito virtual da Caixa. Os outros continuam na maquininha.

**Compra contestada:** o cliente pode contestar a compra no banco dele, e o valor pode sair da conta do restaurante. O aviso e a defesa ficam no app do Mercado Pago; o quadro do Fome Play não mostra. Vale guardar o comprovante da entrega.

**Se algo der errado:** desligar a opção em Configurações tira o cartão do cardápio na hora, e os pedidos já abertos seguem o caminho deles. Desconectar a conta também desliga o cartão.

## Publicação dos produtos só para a mesa

O dono marca um produto como **Só para pedidos na mesa** (Cardápio, Produtos, Editar produto). Ele aparece para quem abre o cardápio pelo QR code da mesa, para quem escolhe a mesa em "Na mesa?" (no alto da lista ou ao lado do nome da casa, no vídeo) ou no fechamento do pedido, e em restaurante sem retirada nem entrega. O cardápio lembra a mesa por 3 horas na mesma aba, para a segunda rodada. Quem pede retirada ou entrega não vê, e o banco recusa (`TABLE_ONLY`). Os pedidos do iFood não passam por aqui: o cardápio de lá é outro.

1. **Aplicar `supabase/migrations/032_so_para_mesas.sql` no Supabase de produção** (SQL Editor, depois da 031; pode ser rodada de novo). O código pode ir ao ar antes: sem ela, a opção não aparece para quem já tem produtos, e o cardápio continua mostrando tudo. Se a 031 for rodada outra vez, rodar a 032 de novo em seguida.
2. Conferir: `select count(*) from information_schema.columns where table_name='products' and column_name='table_only'` deve dar `1`. Marcar um produto e abrir o cardápio pelo QR code de uma mesa (ele aparece) e, em outra aba, pelo link comum (ele some). Na mesma aba não serve: o cardápio ainda lembra a mesa.

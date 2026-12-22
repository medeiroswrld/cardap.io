# Q — iFood e 99Food: pedidos das plataformas no quadro do Fome Play

Data: 18/12/2026. Branch: `melhorias/q-ifood-99food`, a partir de `main` (51fa6cf, já com P — Entregadores no ar).

## Por que

Quem vende pelo cardápio do Fome Play quase sempre também vende pelo iFood e pela 99Food. Hoje o dono opera com três telas abertas: o quadro do Fome Play, o gestor do iFood e o da 99. Os pedidos das plataformas não saem na mesma impressora, não entram no Financeiro e não podem ser levados pelos motoboys cadastrados no Fome Play (spec P). Consumer e Saipos já juntam tudo num quadro só, e é contra eles que o Fome Play compete.

Critérios de sucesso:

- Um pedido feito no iFood (ou na 99) aparece no quadro do Fome Play em poucos segundos, com selo da plataforma, itens, observações, endereço e forma de pagamento.
- O restaurante opera o pedido só pelo Fome Play: aceitar, preparo, pronto, saiu e cancelar voltam para a plataforma.
- Nenhum pedido se perde e nenhum aparece em dobro, mesmo com aviso duplicado, fora de ordem ou perdido.
- Pedido com entrega própria pode ser despachado para um motoboy do Fome Play, com rastreio e acerto.
- O Financeiro e os relatórios mostram as vendas por canal (cardápio próprio, iFood, 99Food).

## Decisões do usuário (18/12/2026)

- **Só pedidos** nesta spec. Cardápio, preços, pausa de produtos e abrir/fechar loja continuam sendo feitos dentro do iFood e da 99.
- **Plano:** só no **Profissional** (e Agência, que herda o Profissional).
- **Caminho técnico:** **aviso da plataforma (webhook) + conferência periódica** (abordagem A abaixo).
- Aceitou as propostas: selo e fluxo por quem entrega, Financeiro separado por canal, clientes das plataformas fora do CRM, iFood primeiro e 99 em seguida.

## Abordagens consideradas

| Caminho | Prós | Contras |
|---|---|---|
| **A) Webhook + conferência (escolhida)** | Roda na estrutura atual (Vercel + Supabase), sem servidor novo; é o modelo que o iFood indica para app centralizado; pedido chega em segundos | Sem garantia de entrega do webhook; a conferência cobre a falha com até ~5 min de atraso |
| B) Polling a cada 30 s | Modelo clássico do iFood, com ACK por evento | Exige processo ligado 24 h (a Vercel não roda em intervalo de 30 s): mais um servidor para pagar e manter, ganho pequeno |
| C) Intermediário pronto (hub de marketplaces) | Mais rápido de ligar | Mensalidade por loja, dependência de terceiro, menos controle |

## Metas, não-metas e anti-metas

**Metas:** vincular a loja do iFood e da 99 ao restaurante; receber pedidos; operar o ciclo de status pelo quadro; cancelar e responder a pedido de cancelamento do cliente; imprimir; despachar com motoboy próprio quando a entrega é da loja; Financeiro e relatórios por canal; passar na homologação do iFood.

**Não-metas (outra spec ou fase 2):** sincronizar cardápio, preços, estoque ou pausa de itens; abrir/fechar/pausar a loja na plataforma; avaliações; conciliação do repasse financeiro real da plataforma; chat com o cliente; rastreio do motoboy próprio enviado ao app do iFood; Rappi, Anota AI, Open Delivery; pedidos de mesa/consumo no local vindos da plataforma com fluxo próprio (ver "Tipos de pedido").

**Anti-metas (seria fracasso mesmo funcionando):**

- Perder um pedido, ou o restaurante só descobrir quando o cliente reclama.
- Pedido duplicado no quadro ou impresso duas vezes por causa de aviso repetido.
- Usar dados de cliente das plataformas para marketing (aba Clientes, reconquista, cupons, WhatsApp). As regras do iFood e da 99 proíbem e isso pode custar a homologação.
- Quebrar ou atrasar o fluxo dos pedidos do cardápio próprio.
- A plataforma cancelar o pedido por falta de confirmação sem o restaurante ter sido avisado.

## Como funciona para o restaurante

### Vincular a loja (Configurações → "iFood e 99Food")

- Cartão novo em Configurações, travado com `PlanLock` fora do Profissional (feature nova `marketplace_orders: "profissional"` em `src/lib/plans.ts`).
- Para cada plataforma: estado (não vinculado / vinculado / com erro), ID da loja na plataforma, data do último pedido recebido, botões "Vincular" e "Desvincular".
- **iFood:** o Fome Play é um app **centralizado** no Portal do Desenvolvedor do iFood. O dono autoriza o Fome Play no portal do parceiro do iFood e informa o ID da loja (merchantId). Ao salvar, o servidor confere pela Merchant API que tem acesso àquela loja; sem acesso, mostra o passo a passo para autorizar.
- **99Food:** mesmo cartão, com o identificador da loja da 99 (APPshopID). Detalhes de autorização dependem da documentação de parceiro da 99 (ver "Deixado para o construtor").
- Um ID de loja externa só pode estar vinculado a um restaurante do Fome Play.

### Pedido chegando

- Entra no quadro na coluna inicial pela regra que já existe (`restaurants.auto_accept_orders`): ligado → confirma na plataforma e entra em "Recebido"; desligado → "Aguardando aceite".
- Cartão com selo **iFood** ou **99Food**, código curto da plataforma (ex.: `#4821` do iFood) além do número do Fome Play, nome do cliente, itens com complementos e observações, endereço, forma de pagamento e se já foi pago online.
- Mesmo alerta sonoro dos pedidos novos (`use-order-alerts`) e impressão automática igual à dos pedidos próprios, quando ligada.
- **Prazo de confirmação:** pedido em "Aguardando aceite" mostra contagem regressiva até o prazo da plataforma (iFood: 8 min). Faltando 3 min, o cartão fica em destaque e o alerta toca de novo.
- **Aceite automático aos 6 min (decisão do usuário, 18/12/2026):** pedido de plataforma que ninguém aceitou nem recusou em 6 minutos é confirmado pelo sistema, entra em "Recebido" e gera um alerta "Aceito automaticamente". Vale também com o "aceitar automaticamente" desligado. Quem dispara é a tarefa periódica (ver Conferência), então funciona sem ninguém com o quadro aberto.
- **Agendado:** pedido com horário marcado mostra "Agendado para HH:MM" e entra normalmente; o restaurante decide quando começar o preparo.

### Quem entrega

- **Entregador da plataforma:** o fluxo para em "Pronto" com o rótulo "Aguardando coleta (iFood)"; o botão Despachar não aparece. A plataforma conclui o pedido; quando ela avisa a conclusão, o pedido vai para "Entregue".
- **Entrega da loja:** fluxo normal de entrega do Fome Play, com Despachar, motoboy, rastreio interno, alertas e acerto (spec P). "Saiu para entrega" avisa a plataforma.
- **Retirada:** "Pronto" avisa a plataforma que está pronto para retirar; "Entregue" fecha.

### Cancelar

- **Pelo restaurante:** o botão Cancelar de pedido de plataforma abre a lista de motivos **da própria plataforma** (o iFood fornece os códigos aceitos por pedido); só cancela aqui depois que a plataforma aceita.
- **Pela plataforma ou cliente:** o pedido vai para "Cancelado" com o motivo recebido e um alerta no quadro. Se já estava impresso, o alerta diz para separar o pedido.
- **Pedido de cancelamento do cliente** (quando a plataforma pede a decisão da loja): cartão mostra "Cliente pediu para cancelar" com "Aceitar" e "Recusar", dentro do prazo informado pela plataforma.

### Financeiro e relatórios

- Pedidos de plataforma entregues entram nas vendas do Financeiro em linhas próprias ("iFood", "99Food"), separadas das formas de pagamento do cardápio próprio.
- Comissão **estimada** por canal: iFood usa o `ifood_fee_percent` que já existe; 99Food ganha `food99_fee_percent` (mesma faixa 0–60, sem padrão: enquanto o dono não informar, a estimativa da 99 não aparece). É estimativa, rotulada como tal; o repasse real não é conciliado (não-meta).
- O relatório "Resultados" (economia contra o iFood) passa a considerar **só** pedidos do cardápio próprio na base, para não contar o próprio iFood como economia.
- O relatório de Origem mostra iFood e 99Food como canais.
- Venda conta quando o pedido chega a "Entregue", pelo total que o cliente pagou, igual aos pedidos próprios; cancelado não conta, mesmo se já impresso. A comissão estimada é calculada sobre esse total.

### Motoboy próprio levando pedido de plataforma

- Pagamento na entrega (dinheiro ou maquininha do restaurante) conta no acerto como hoje; pedido **pago online** na plataforma não gera dinheiro a receber do motoboy.
- A taxa do motoboy segue a regra da spec P.

## Arquitetura

### Fluxo de entrada

1. A plataforma chama `POST /api/marketplaces/<canal>/webhook`.
2. A rota valida a assinatura sobre o **corpo bruto** (iFood: assinatura HMAC com o segredo do app; 99: assinatura com o app secret); assinatura inválida → 401 e nada é gravado.
3. Grava o evento bruto em `marketplace_events` com chave única (canal + id do evento); repetido → responde 200 sem reprocessar.
4. Responde 200 rápido (o iFood exige resposta em até 30 s). O processamento roda na mesma requisição se couber com folga, senão é retomado pela conferência.
5. Processar um evento de pedido novo: busca os detalhes do pedido na API da plataforma, cria o pedido numa única função SQL idempotente (`unique(channel, external_id)`), registra o evento em `order_status_events`.
6. Eventos de status (confirmado, cancelado, concluído, pedido de cancelamento) passam por uma função própria, `apply_platform_event` (decisão minha), e não por `apply_order_transition`, cujas regras são de quem opera o quadro (estimativa obrigatória, motivo mínimo, `pronto → entregue` proibido na entrega). Regras da função:
   - A **plataforma manda** em cancelamento e conclusão: cancelamento vale em qualquer estado aberto, com o motivo recebido (ou "Cancelado pela plataforma"); conclusão leva a "Entregue" de qualquer estado aberto.
   - Cancelamento com o pedido numa saída de motoboy: tira o pedido da saída como o "Voltar para a loja" da spec P (fecha a saída se ficar vazia), marca o pedido como cancelado e gera alerta no quadro e no app do motoboy (pela atualização da saída). Não gera taxa de motoboy.
   - Confirmação vinda da plataforma em "Aguardando aceite" leva a "Recebido" sem estimativa.
   - Evento que levaria o pedido para trás (ex.: "confirmado" chegando com o pedido já "Pronto") é registrado e ignorado. A ordem dos estados é a única proteção; não há número de sequência.
   - `order_status_events` ganha `actor_kind text not null default 'equipe' check (actor_kind in ('equipe','entregador','plataforma'))`; o evento da plataforma tem `actor_id` nulo.
   - As transições feitas **pelo quadro** em pedido de plataforma continuam passando por `apply_order_transition`, com dois ajustes só para `channel <> 'propria'`: "Pronto → Entregue" é permitido quando `external_logistics` (coleta pela plataforma) e "aceitar" não exige estimativa.

### Conferência (reconciliação)

- A cada ~5 min, para cada loja vinculada: consulta eventos recentes na plataforma (iFood: polling de eventos com o header de lojas e ACK dos eventos lidos) e processa o que faltou.
- **Gatilho principal:** o quadro de pedidos aberto já faz polling do workspace; o servidor aproveita essas chamadas para rodar a conferência **só do restaurante daquele quadro**, no máximo uma vez a cada 5 min (trava no banco para não rodar em paralelo). Restaurante sem quadro aberto fica com a tarefa periódica abaixo.
- **Contas Agência:** cada restaurante vincula a própria loja; o app do Fome Play (um par de credenciais) atende todos, e o webhook encontra o restaurante pelo ID da loja.
- **Tarefa periódica, a cada 1 minuto (decisão minha):** o Supabase Cron (`pg_cron` + `pg_net`) chama `POST /api/cron/marketplaces-reconcile` com o `CRON_SECRET` (guardado no Vault do Supabase). Não depende do plano da Vercel. A cada chamada: aceita os pedidos de plataforma parados em "Aguardando aceite" há 6 min ou mais, reenvia a fila de saída vencida e roda a conferência das lojas cuja última conferência tem 5 min ou mais. A rota limita o trabalho por chamada para caber no tempo da função.
- A migração que agenda o `pg_cron` fica separada (025) e é aplicada à mão no Supabase de produção, com o passo a passo em `docs/piloto.md`; os testes PGlite não dependem dela.

### Fluxo de saída

- Cada mudança de status de pedido de plataforma feita no quadro grava um item em `marketplace_outbox` **na mesma transação** da mudança, e a rota tenta enviar na hora.
- Falhou → fica na fila com tentativas e o último erro; a conferência reenvia. O cartão mostra "Não sincronizado com o iFood" com "Tentar de novo".
- Mapeamento iFood (nomes exatos dos endpoints na doc oficial): aceitar → confirm; em preparo → startPreparation; pronto → readyToPickup (retirada e entrega da plataforma); saiu para entrega → dispatch (entrega da loja); cancelar → requestCancellation com o código escolhido; aceitar/recusar pedido de cancelamento do cliente → endpoints de resposta da plataforma.
- Transição que a plataforma recusar (ex.: pedido já cancelado lá) → o quadro recarrega o pedido e mostra a mensagem.

### Autenticação com as plataformas

- Credenciais do app em variáveis de ambiente (`IFOOD_CLIENT_ID`, `IFOOD_CLIENT_SECRET`, `FOOD99_APP_ID`, `FOOD99_APP_SECRET`, mais o que a 99 exigir). Só placeholders em `.env.example`; nunca no banco nem no cliente.
- Token do iFood (client_credentials) guardado em cache no servidor até expirar; renovado sob demanda.
- Exceção posterior (22/12, Conectar iFood, migrações 027 a 029): app distribuído não tem webhook no iFood, então os restaurantes conectados usam o polling da opção B a cada 30 s. Quem chama é o Supabase Cron (pg_cron aceita intervalo em segundos), não um servidor ligado 24 h. No app distribuído, o token de cada restaurante vem da autorização do dono. Por isso fica no banco, cifrado com uma chave derivada do `IFOOD_CONNECT_CLIENT_SECRET`, e só o servidor lê. As chaves dos apps continuam só na env. Detalhes em `docs/homologacao-ifood.md`.
- Ambiente de testes e produção pela variável de URL base de cada plataforma.

## Modelo de dados (migração 024)

- `orders`:
  - `channel text not null default 'propria' check (channel in ('propria','ifood','99food'))`
  - `external_id text`, `external_display_id text`, `external_logistics boolean` (true = entregador da plataforma), `scheduled_for timestamptz`, `external_payload jsonb` (só `{orderType}`, o tipo do pedido na plataforma; por privacidade o pedido bruto não é guardado — decisão da revisão final)
  - `unique (channel, external_id)`; check: `channel = 'propria'` ⇔ `external_id is null`
  - `guest_session_id` passa a aceitar nulo **só** para `channel <> 'propria'` (check); `customer_phone` aceita o telefone/localizador que a plataforma fornecer (pode ser mascarado).
  - `payment_method` ganha o valor `online` (pago na plataforma); os checks de pagamento existentes continuam valendo para `channel = 'propria'`.
- `order_items`: `product_id` aceita nulo **só** em pedido de plataforma; colunas `external_code text` e `details text` (complementos e observações como texto, até 1000 caracteres). Itens de plataforma não referenciam produtos do Fome Play.
- `marketplace_links(restaurant_id, channel, external_store_id, status, linked_at, last_event_at, last_error)`; `unique(channel, external_store_id)`; `unique(restaurant_id, channel)`.
- `marketplace_events(id, channel, external_event_id, external_store_id, restaurant_id, kind, payload jsonb, received_at, processed_at, error)`; `unique(channel, external_event_id)`; apagados após 7 dias pelo cron diário de limpeza.
- `marketplace_outbox(id, restaurant_id, order_id, channel, action, payload, attempts, next_attempt_at, last_error, done_at)`.
- `restaurants.food99_fee_percent numeric(5,2)` nulo por padrão.
- RLS e grants como no resto do projeto: tabelas novas com RLS e revoke; escrita só por funções `security definer` ou service role; membros leem os pedidos como hoje.
- O pedido de plataforma **não** cria nem atualiza a tabela de clientes do CRM, não aplica cupom e não conta para reconquista.
- **Fora dos fluxos do cliente** (decisão minha): pedido de plataforma não tem página de acompanhamento do Fome Play nem aviso ao cliente por WhatsApp; o cliente acompanha no app da plataforma. Todo código que lê `guest_session_id` ou monta link de acompanhamento filtra `channel = 'propria'`.
- **Número e dados mínimos:** o pedido recebe o número normal do Fome Play (`number`) e mostra o código da plataforma ao lado, no quadro e no cupom impresso. Guarda nome do cliente, telefone ou localizador como a plataforma mandar e, na entrega, o endereço completo com complemento e referência.
- **Pagamento:** `online` (pago na plataforma, nada a receber), `dinheiro` (com o troco informado pela plataforma em `change_for_cents`) ou `cartao` (maquininha na entrega). Pagamento dividido entre online e na entrega guarda como forma o que falta receber na porta e mostra o detalhe no cartão.

## Tipos de pedido

- Entrega (da loja ou da plataforma) → `fulfillment = 'entrega'`, `external_logistics` conforme a plataforma.
- Retirada → `fulfillment = 'retirada'`.
- Qualquer outro tipo (consumo no local, mesa da plataforma) → entra como `retirada` com o rótulo do tipo original no cartão, para **nunca descartar** um pedido.

## Plano e cobrança

- Vincular exige o Profissional. Se o plano cair ou a cobrança for bloqueada depois de vinculado, **os pedidos continuam entrando e podem ser operados** (perder pedido de cliente real é pior), com um aviso fixo no quadro para regularizar. Decisão minha; custo se errado: o recurso fica usável fora do plano até o dono desvincular.

## Erros e casos de borda

- Aviso repetido ou fora de ordem: idempotência por id de evento e por id de pedido; transição inválida para o estado atual é registrada e ignorada.
- Detalhes do pedido indisponíveis na hora: evento fica pendente e a conferência tenta de novo; o quadro mostra um aviso "Pedido do iFood chegando…" se o evento existe há mais de 1 min sem pedido criado.
- Loja externa sem vínculo: evento gravado com erro, sem pedido; aparece no log.
- Token ou credencial inválidos: `marketplace_links.status = 'erro'` e aviso no cartão de Configurações e no quadro.
- Restaurante desvincula com pedidos abertos: os abertos continuam operáveis até fechar; eventos novos daquela loja passam a ser ignorados.

## Privacidade

- Dados de cliente vindos das plataformas são usados só para preparar e entregar o pedido. Ficam no pedido como os do cardápio próprio; o payload bruto do evento é apagado em 7 dias.
- Atualizar a página de privacidade com essa finalidade.

## Testes

- Unitários: validação de assinatura (válida, inválida, corpo alterado), conversão do pedido de cada plataforma para o formato do Fome Play com payloads de exemplo gravados em `tests/fixtures`, mapeamento de status para chamadas de saída.
- Banco (PGlite): criação idempotente, duplicado e fora de ordem, transições com ator plataforma, checks de `channel`/`guest_session_id`/`product_id`, pedido de plataforma fora do CRM e dos cupons, Financeiro por canal, Resultados sem pedidos de plataforma, isolamento entre restaurantes.
- Rota: webhook com assinatura inválida não grava nada; evento repetido responde 200 sem duplicar.
- Homologação do iFood no ambiente de testes com loja de teste, seguindo o roteiro oficial (módulos Order e Events).

## Ordem de entrega

1. Base comum: migração, criação idempotente, outbox, quadro com selo e prazos, Financeiro e relatórios por canal, Configurações.
2. Adaptador iFood + homologação no ambiente de testes.
3. Adaptador 99Food, quando a 99 liberar a documentação de parceiro e o sandbox.

## Deixado para o construtor

- Nomes exatos de eventos, endpoints e cabeçalhos de cada plataforma, seguindo a documentação oficial no momento da implementação.
- Se o iFood exige algum sinal periódico ("heartbeat") para manter a loja conectada quando o app usa webhook: verificar no ambiente de testes; se exigir, a conferência envia esse sinal.
- Detalhes da 99Food (autorização da loja, formato de assinatura, retentativas), que dependem do acesso à documentação de parceiro.
- Desenho visual do selo e do cartão, seguindo os tokens e componentes do projeto.

## Pré-requisitos com o usuário

- Conta da empresa (CNPJ) no Portal do Desenvolvedor do iFood, com o app Fome Play criado como **centralizado**, e loja de teste.
- Pedido de acesso de parceiro à 99Food.
- Variáveis de ambiente das plataformas na Vercel.

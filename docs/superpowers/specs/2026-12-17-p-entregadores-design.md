# P — Entregadores: despacho, app do motoboy e rastreio

Data: 17/12/2026. Branch sugerida: `melhorias/p-entregadores`, a partir de `melhorias/piloto`.

## Por que

O Fome Play já recebe pedidos de entrega (spec G: bairros com taxa e tempo, `saiu_para_entrega`), mas o pedido "some" quando sai da loja: o restaurante não sabe quem levou, onde o motoboy está, se está atrasado, nem quanto deve pagar a cada um no fim do dia. Sistemas como Consumer, Saipos e o próprio iFood têm isso. O usuário quer competir com essas empresas e pediu rastreio **prático**: a localização não pode parar quando o motoboy apaga a tela.

Critérios de sucesso:

- O restaurante cadastra motoboys, atribui pedidos prontos a um deles (um ou vários por saída) e o motoboy recebe tudo no celular.
- Com o app Android em rota, a posição chega ao servidor com a tela apagada e com outro app aberto (ex.: Waze), por toda a saída.
- O restaurante vê no mapa onde cada motoboy está e é avisado quando uma entrega passa do tempo previsto ou o motoboy fica sem sinal.
- O cliente da entrega vê o motoboy no mapa enquanto o pedido dele está a caminho.
- No fim do dia, o restaurante vê por motoboy: entregas, valor a pagar e dinheiro a devolver; ao acertar, a despesa entra no Financeiro.

## Decisões do usuário

- **App Android primeiro** (17/12/2026). iPhone fica para uma fase seguinte; até lá, motoboy com iPhone usa o **link de entregas** no navegador (funciona só com a tela ligada).
- Rastreio contínuo com tela apagada é requisito; por isso app nativo, não só link.
- iFood/99Food (spec Q) e robô de WhatsApp (spec R) são projetos separados, depois deste.

## Abordagens consideradas

| Caminho | Prós | Contras |
|---|---|---|
| **A) App Android nativo + link web para iPhone (escolhido)** | Rastreio com tela apagada no Android (maioria dos motoboys); APK instalável por link sem esperar loja; Play Store custa US$ 25 uma vez | iPhone só com tela ligada até a fase 2 |
| B) Android e iPhone juntos | Todos cobertos | Apple cobra US$ 99/ano e revisa com rigor localização "sempre"; risco de semanas de atraso |
| C) Localização em tempo real do WhatsApp | Custo zero, funciona com tela apagada | Fora do sistema: sem mapa do cliente, sem alerta de atraso, sem histórico |
| D) Só link no navegador | Simples | Para quando a tela apaga — exatamente o que o usuário rejeitou |

## Metas, não-metas e anti-metas

**Metas:** cadastro de entregadores; despacho; app Android com rastreio em segundo plano; link web de reserva; mapa na gestão; alertas de atraso e sem sinal; rastreio para o cliente; acerto diário integrado ao Financeiro.

**Não-metas (fase 2 ou outra spec):** app iPhone; geocodificação do endereço do cliente (pino de destino e previsão por distância); roteirização automática / ordem ótima das paradas; despacho automático; push de nova saída no app; prova de entrega com foto ou assinatura; chat motoboy–cliente; integração com entregadores do iFood/99; marketplace de motoboys freelancers.

**Anti-metas (seria fracasso mesmo funcionando):**
- Rastrear o motoboy fora de uma saída ativa ou sem ele saber. A localização só é coletada entre "Saí" e o fim da saída, sempre com notificação fixa visível no Android.
- Mostrar ao cliente a posição do motoboy depois que o pedido dele foi entregue, ou o histórico do trajeto.
- Mostrar o pedido como entregue sem a ação do motoboy ou da equipe.
- App que exige o motoboy criar conta, senha ou e-mail.

## Restrições

- Next.js 16 / Supabase / Vercel existentes (ler `node_modules/next/dist/docs/` antes de escrever código, conforme `AGENTS.md`).
- Endereços de entrega hoje são texto por bairro, sem coordenadas (`order_addresses`, migration 011). Por isso a previsão usa o tempo do bairro, não distância.
- O motoboy não é usuário do Supabase Auth; não pode receber permissões de `restaurant_members`.
- LGPD: localização é dado pessoal do motoboy. Coleta só em rota, finalidade declarada, retenção limitada.
- Android 14+: rastreio em segundo plano exige serviço em primeiro plano do tipo `location` e notificação persistente; a Play Store exige declaração de uso de localização em segundo plano e vídeo demonstrando o recurso.
- CSP (`src/lib/security-headers.ts`) precisa liberar o servidor de mapas em `img-src`/`connect-src`.

## Como fica

### 1. Banco (migration `023_couriers.sql`)

**`couriers`** — entregadores do restaurante.
- `id uuid pk`, `restaurant_id uuid not null references restaurants on delete cascade`, `name text (2–60)`, `phone text` (WhatsApp, mesma normalização do checkout), `fee_cents integer not null default 0 check (0–100000)` (valor por entrega), `active boolean default true`, `created_at`.
- `last_lat double precision`, `last_lng double precision`, `last_accuracy_m real`, `last_seen_at timestamptz` (última posição; alimenta mapa e alertas).
- RLS: membros leem; só o dono cria/edita (RPC `save_courier`).

**`courier_devices`** — pareamento do celular, sem conta.
- `id uuid pk`, `courier_id uuid not null references couriers on delete cascade`, `restaurant_id uuid not null`, `token_hash text not null unique` (SHA-256 do token; o token só existe no celular), `platform text check in ('android','web')`, `created_at`, `last_used_at`, `revoked_at`.
- **`courier_pairing_codes`**: código de 6 dígitos gerado pelo dono, válido 10 minutos, uso único, único entre os códigos ativos. Contra tentativa e erro: no máximo 10 tentativas por IP a cada 10 minutos (tabela própria, porque o limitador existente exige um restaurante e o código ainda não diz qual é).
- Um celular pode estar pareado com mais de um restaurante (um registro por restaurante); o app guarda uma lista.

**`delivery_runs`** — uma saída do motoboy com um ou mais pedidos.
- `id uuid pk`, `restaurant_id`, `courier_id`, `status text check in ('atribuida','em_rota','concluida','cancelada')`, `created_at`, `started_at`, `finished_at`.
- Regra: um motoboy tem no máximo uma saída `atribuida` ou `em_rota` por restaurante (índice único parcial).

**`orders`** — novas colunas: `run_id uuid null` (FK composta com `restaurant_id`), `courier_fee_cents integer null` (cópia do `fee_cents` do motoboy no momento da atribuição — mudar o valor depois não altera entregas antigas), `out_at timestamptz`, `delivered_at timestamptz`, `delivery_issue text null` (motivo de problema relatado pelo motoboy, ≤ 200).

**`courier_locations`** — trilha da saída (para a linha no mapa da gestão e suporte em caso de reclamação).
- `run_id`, `restaurant_id`, `courier_id`, `lat`, `lng`, `accuracy_m`, `recorded_at` (hora do celular), `received_at`. Índice por `(run_id, recorded_at)`.
- Sem leitura pública. Só membros do restaurante leem, e só a trilha das últimas 24 h na interface.
- **Retenção: 30 dias**, apagada por um Vercel Cron diário (`/api/cron/purge-courier-locations`, protegido por `CRON_SECRET`).

**`courier_settlements`** — acertos.
- `id`, `restaurant_id`, `courier_id`, `fee_from_cash boolean`, `paid_failed_runs boolean`, `failed_runs int`, `cash_received_cents`, `day date` (data de calendário de `delivered_at` no fuso do restaurante, como o Financeiro faz com a data dos pedidos; não existe regra de virada da madrugada), `deliveries int`, `fees_cents`, `cash_to_return_cents`, `finance_entry_id uuid null`, `settled_at`, `settled_by`.
- Despesa no Financeiro só é criada se `fees_cents > 0` (`finance_entries.amount_cents` precisa ser positivo).

**Regras do acerto escolhidas pelo estabelecimento** (decisão do usuário, 17/12/2026: "deixa o estabelecimento decidir"). Duas colunas novas em `restaurants`, editadas pelo dono em Configurações → Entrega:
- `courier_fee_from_cash boolean not null default false` — **"O motoboy desconta a taxa do dinheiro que recebeu"**. Ligado: dinheiro a devolver = dinheiro recebido − taxas do dia (se der negativo, o restaurante paga a diferença ao motoboy). Desligado: o motoboy devolve todo o dinheiro e recebe as taxas à parte.
- `courier_paid_failed_runs boolean not null default true` — **"Pagar a taxa quando o pedido sai e é cancelado"** (ex.: cliente não atendeu). Vale para pedidos cancelados depois de `out_at` que estavam numa saída. Pedido que "voltou para a loja" não conta.
- O acerto usa as regras vigentes no momento de clicar em Acertar e grava no registro quais foram usadas (`fee_from_cash`, `paid_failed_runs`), para o histórico não mudar se o dono trocar a configuração depois.
- A tela de Acerto mostra a conta por extenso: "8 entregas × R$ 6 = R$ 48 · dinheiro recebido R$ 230 · devolver R$ 182".
- Único por `(restaurant_id, courier_id, day)`.

**`finance_entries`**: acrescentar a categoria `'entregadores'` ao `check` de `category` (020). O acerto cria uma despesa paga nessa categoria.

**Transições de status:** hoje `advance_order` exige usuário logado (`is_member`, `auth.uid()` em `order_status_events.actor_id`) e o motoboy não tem conta. A 023 extrai a regra de transição para uma função interna (`apply_order_transition`) chamada por `advance_order` (equipe) e pelas RPCs do motoboy, e acrescenta `order_status_events.actor_courier_id uuid null` para registrar qual motoboy fez a mudança. A 023 também passa a permitir: `pronto → cancelado` (com motivo) e `saiu_para_entrega → pronto` ("voltou para a loja"). `src/lib/order-flow.ts` espelha essas transições.

**Ações manuais da equipe continuam valendo e ficam coerentes com a saída:** "Saiu" num pedido atribuído inicia a saída inteira (grava `out_at`); "Entregue" grava `delivered_at` e conta como entrega daquele motoboy; "Saiu" num pedido sem motoboy funciona como hoje e não entra em nenhum acerto.

**Problema relatado:** a gestão mostra três opções — **Tentar de novo** (mesmo motoboy, segue em rota), **Voltar para a loja** (pedido volta a `pronto`, sai da saída, a cópia da taxa é apagada; pode ser despachado para outro) ou **Cancelar** (com motivo).

**RPCs novas** (todas validam restaurante, papel e estado esperado, como `advance_order`):
- `save_courier`, `create_pairing_code` (dono).
- `assign_run(p_restaurant, p_courier, p_orders uuid[])` (dono ou operação): só pedidos `entrega` em `pronto` e sem `run_id`; cria a saída `atribuida`; copia `courier_fee_cents`. `unassign_run` devolve os pedidos se a saída ainda não começou.
- `courier_start_run(p_token_hash, p_run)`: saída → `em_rota`; pedidos → `saiu_para_entrega` (passando pela mesma regra de `advance_order` para manter `order_status_events`), grava `out_at`.
- `courier_finish_order(p_token_hash, p_order, p_result)`: `entregue` (grava `delivered_at`) ou `problema` (grava `delivery_issue`; o pedido continua `saiu_para_entrega` e a gestão é alertada; a equipe decide cancelar ou reenviar). Quando todos os pedidos da saída estão entregues ou cancelados, a saída vira `concluida`.
- `courier_push_locations(p_token_hash, p_run, p_points jsonb)`: até 50 pontos por chamada; descarta pontos fora de uma saída `em_rota` daquele dispositivo, com hora no futuro ou mais antigos que 2 h; atualiza `last_*` do motoboy com o ponto mais recente.
- `settle_courier_day(p_restaurant, p_courier, p_day)` (dono): calcula e grava o acerto e a despesa no Financeiro, uma vez por dia (refazer exige desfazer).

### 2. API

- `POST /api/courier/pair` — `{ code }` → `{ token, restaurant: { id, name, logo }, courier: { name } }`. O token (32 bytes aleatórios) é devolvido uma única vez.
- Rotas do motoboy autenticadas por `Authorization: Bearer <token>` (sem cookie): `GET /api/courier/me` (saída atual e pedidos), `POST /api/courier/runs/[id]/start`, `POST /api/courier/orders/[id]/finish`, `POST /api/courier/locations`.
- O que o motoboy recebe por pedido: número, nome do cliente, telefone (para ligar/WhatsApp), endereço completo, referência, forma de pagamento, total a cobrar, troco, e se é Pix já pago. Nada de histórico do cliente.
- Gestão (sessão do membro): `GET/POST /api/restaurants/[id]/couriers`, `POST .../couriers/[cid]/pairing-code`, `DELETE .../couriers/[cid]/devices/[did]` (revogar celular), `POST .../runs` (atribuir), `GET .../couriers/live` (posições, saídas e alertas), `GET/POST .../couriers/settlements`.
- Cliente: a resposta do acompanhamento do pedido (já consultada a cada 5 s) ganha `courier: { first_name, lat, lng, last_seen_at } | null`, preenchido **somente** enquanto o pedido estiver `saiu_para_entrega` e com saída `em_rota`.
- Todas as rotas novas entram no wrapper de observabilidade e na lista fechada de códigos de erro; limites por IP no pareamento e por dispositivo no envio de posições.

### 3. App do motoboy (Android)

- Pasta `entregador-app/` na raiz do repositório, com `package.json` próprio, fora do `tsconfig`/ESLint do Next.
- **Expo (React Native) + `expo-location` + `expo-task-manager`**, que dão rastreio em segundo plano com serviço em primeiro plano no Android. Build com EAS Build (APK para instalar por link; AAB para a Play Store).
- Telas:
  1. **Parear**: digitar o código de 6 dígitos que o restaurante mostra (ou ler o QR desse código). Lista de restaurantes pareados.
  2. **Minhas entregas**: saída atual com os pedidos em ordem de atribuição; cada um com endereço, botão "Abrir no Maps/Waze", ligar/WhatsApp do cliente, valor a cobrar.
  3. **Saí**: pede permissão de localização "o tempo todo" na primeira vez (com tela explicando por quê e quando o rastreio acontece) e inicia a notificação fixa "Fome Play: entrega em andamento".
  4. Em cada pedido: **Entreguei** ou **Tive um problema** (motivo curto).
  5. Ao terminar a saída, o rastreio para sozinho e a notificação some.
- Rastreio: um ponto a cada ~15 s ou 50 m (o que vier primeiro), precisão equilibrada. Pontos ficam numa fila local e são enviados em lotes; sem internet, acumulam e sobem quando voltar.
- Atualizações da lista: o app consulta `/api/courier/me` a cada 20 s com a tela aberta. Sem push nesta fase: ao despachar, a gestão oferece um botão "Avisar no WhatsApp" com mensagem pronta.
- Distribuição: página `/entregador` no site com o link do APK e instruções ("permitir apps desta fonte"). Play Store quando a conta e a declaração de localização estiverem aprovadas.

### 4. Link de entregas (iPhone e reserva)

- `/e` no site: mesmo fluxo do app (parear, minhas entregas, saí, entreguei) usando `navigator.geolocation.watchPosition` e as mesmas APIs.
- Aviso fixo na tela: "Mantenha esta tela aberta para o restaurante acompanhar a entrega." Usa Wake Lock quando o navegador permite.
- O token fica no `localStorage` do navegador.

### 5. Gestão

Nova seção **Entregas** na barra lateral (entre Pedidos e Cardápio), visível para dono e operação, com abas:

- **Ao vivo**: mapa com o restaurante e cada motoboy em rota (pino com nome e "há X s"); trilha das últimas posições da saída; ao lado, lista de saídas com pedidos, tempo desde "Saí" e status. Atualiza a cada 10 s.
- **Entregadores** (só dono): cadastro (nome, WhatsApp, valor por entrega, ativo), gerar código de pareamento, ver e revogar celulares.
- **Acerto** (só dono): por dia e por motoboy — entregas concluídas, total a receber (soma de `courier_fee_cents`), dinheiro a devolver (soma dos totais em dinheiro entregues) e botão **Acertar** que grava o acerto e a despesa "Entregadores" no Financeiro.

```
Entregas   [Ao vivo] [Entregadores] [Acerto]
┌──────────────────────────────┬─────────────────────────┐
│            MAPA              │ João · em rota 12 min   │
│   🏠 restaurante              │  #104 Centro   ✓        │
│        🛵 João (há 8 s)       │  #107 Vila Nova ⚠ atraso│
│              🛵 Pedro (sem    │ Pedro · sem sinal 4 min │
│                 sinal)       │  #109 Jardim            │
└──────────────────────────────┴─────────────────────────┘
```

No **quadro de pedidos** (`order-board.tsx`): pedidos de entrega em "Pronto" ganham o botão **Despachar**, que abre a escolha do motoboy e permite marcar outros pedidos prontos para a mesma saída. O cartão mostra o motoboy atribuído e, em rota, os alertas. A equipe continua podendo marcar "Saiu"/"Entregue" manualmente (para quem ainda não usa o app).

Localização do restaurante: em Configurações → Entrega, o dono marca o restaurante no mapa (um pino). Sem isso o mapa centraliza no primeiro motoboy.

**Alertas** (no quadro e na aba Ao vivo, com o mesmo som do alerta de novo pedido):
- **Atrasado**: agora > `created_at` + `orders.estimate_minutes` (o tempo total que a equipe já prometeu ao cliente ao aceitar; vem do bairro e pode ser alterado no aceite). Não usar `out_at` + tempo do bairro: o tempo do bairro já inclui o preparo e contaria duas vezes.
- **Sem sinal**: saída em rota e `last_seen_at` há mais de 3 min.
- **Problema relatado** pelo motoboy.

### 6. Cliente

Na tela de acompanhamento do pedido de entrega, quando o status é "Saiu para entrega": mapa pequeno com o pino do motoboy (primeiro nome) e do restaurante, "atualizado há X s" e a previsão "chega até HH:MM" calculada por `created_at` + `orders.estimate_minutes` (a mesma estimativa que a tela já mostra, agora como horário). Sem trilha, sem posição antes de sair ou depois de entregue. Se não houver posição recente, mostra só a previsão.

```
Saiu para entrega
┌───────────────────────┐
│   🏠        🛵 João    │
│                       │
└───────────────────────┘
Atualizado há 10 s · chega até 20:45
```

### 7. Mapas

Leaflet com tiles raster de um provedor configurável por variável (`NEXT_PUBLIC_MAP_TILES_URL` + atribuição). Desenvolvimento com OpenStreetMap; produção com um provedor de plano gratuito compatível com uso comercial (ex.: MapTiler), porque a política dos tiles públicos do OSM não permite uso intenso em produto. Atualizar a CSP com o host escolhido.

### 8. Planos

Essencial tem cadastro de entregadores, despacho e o app/link (sem mapa). Profissional e Agência têm tudo: mapa Ao vivo, alertas, rastreio para o cliente e Acerto. Bloqueio no servidor com `requirePlan` e cadeado na interface, como na spec O.

No Essencial **não se coleta localização**: `/api/courier/me` informa `tracking: false`, o app faz "Saí" sem pedir permissão de localização nem abrir a notificação, e `courier_push_locations` rejeita envios de restaurante sem o recurso. Restaurante bloqueado por cobrança: as rotas do motoboy seguem a mesma regra dos pedidos (param junto).

### 9. Privacidade

- Textos de privacidade do restaurante e uma tela no app explicam: o que é coletado (localização), quando (só em rota), quem vê (equipe do restaurante; o cliente só durante a entrega dele), por quanto tempo (30 dias).
- Revogar o celular invalida o token; excluir o motoboy remove os dados pessoais dele e mantém nos pedidos só "Entregador removido" (mesmo padrão do CRM).

## Testes

- Banco (`scripts/test-couriers.mjs`, dentro de `test:database`): isolamento entre restaurantes; token revogado ou de outro restaurante rejeitado; atribuição só de pedidos `entrega` prontos; transições consistentes com `advance_order`; pontos fora de saída descartados; acerto idempotente e despesa correta nas quatro combinações das regras do estabelecimento (incluindo dinheiro a devolver negativo); categoria nova no Financeiro.
- Regras puras (`src/lib/courier-*.ts`): cálculo de atraso, sem sinal, totais do acerto, normalização de pontos.
- Playwright: despachar dois pedidos para um motoboy; link `/e` com geolocalização simulada mostra o motoboy no mapa da gestão e no acompanhamento do cliente; posição some do cliente após "Entreguei"; alerta de atraso com relógio simulado.
- App: teste manual documentado num Android real — rota de 15 min com a tela apagada e Waze aberto, conferindo a trilha no mapa. Registrar o modelo do aparelho e a versão do Android.

## Ordem de publicação

1. Aplicar a 023 no Supabase de produção antes do código.
2. Configurar `CRON_SECRET` e `NEXT_PUBLIC_MAP_TILES_URL` na Vercel.
3. Publicar o site; testar despacho e link `/e`.
4. Gerar o APK, testar no Android real, publicar o link em `/entregador`.
5. Conta Play Store e declaração de localização em segundo plano (pode correr em paralelo).

## Chamadas minhas (para o usuário conferir)

- Pareamento por código de 6 dígitos, sem conta para o motoboy.
- Expo/React Native para o app; APK por link antes da Play Store.
- Previsão pelo tempo do bairro, sem geocodificar o endereço do cliente nesta fase.
- Retenção da trilha: 30 dias.
- Divisão Essencial/Profissional da seção 8.
- Valor fixo por entrega por motoboy (não por bairro).
- Sem push de nova saída no app nesta fase; aviso pelo WhatsApp.
- Atraso e previsão do cliente medidos pela estimativa total do pedido (`created_at` + `estimate_minutes`).
- Dia do acerto pela data de entrega, em data de calendário.
- Essencial sem coleta de localização.
- Problema relatado: tentar de novo, voltar para a loja ou cancelar; a equipe pode cancelar pedido pronto.
- Padrões das regras do acerto: motoboy devolve todo o dinheiro (desligado) e recebe a taxa de corrida cancelada (ligado).
- Excluir motoboy anonimiza o cadastro em vez de apagar em cascata, para preservar o histórico; a última posição é limpa ao fim de cada saída.

## Fica para o construtor

Detalhes de layout seguindo o design system K; nomes exatos de componentes; intervalo fino de envio de posição para equilibrar bateria; textos de erro em português na lista de códigos.

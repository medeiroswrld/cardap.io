# Homologação do iFood: roteiro

Assistente do Portal do Desenvolvedor do iFood para os módulos **Order** e **Events**, conferido em 22/12/2026 com os "Critérios de homologação" da documentação oficial. Este roteiro detalha o último item da seção do iFood em [piloto.md](piloto.md).

- **Quem faz:** só o dono do app, ou seja, a conta que criou o **Fome Play** no portal.
- **Tentativas:** uma a cada 4 horas por app. Se reprovar, a próxima tentativa só sai 4 horas depois.
- **Prints:** cada etapa aceita até 5. No Mac, Cmd+Shift+4 tira o print de uma área da tela. Além do quadro, o portal tem **Logs da API**: **HTTP Requests** mostra cada chamada do Fome Play com o código de resposta, e **Eventos** mostra cada evento entregue ao webhook. Os dois servem de prova. Se a coluna do código ficar cortada, diminua o zoom da página (Cmd + -).
- **Duração:** uns 40 minutos.

## Antes de começar

1. Abra o Fome Play no restaurante de teste (Brasa Burger), na seção **Pedidos**.
2. Em **Configurações → iFood e 99Food**, confira se aparece "Loja 4417280 · Vinculada".
3. Confira se não há pedido de teste do iFood aberto no quadro. Pedido de teste parado é concluído pelo próprio iFood cerca de 30 minutos depois de criado (foi assim com o #300 e o #303 em 22/12).

## No portal: Homologação → Nova homologação

As quatro escolhas antes das etapas:

| Pergunta | Escolha |
|---|---|
| Selecione seu aplicativo | **Fome Play** (o app de produção, categoria PDV) |
| Quais módulos deseja homologar? | **Order** e **Events** |
| Selecione a loja | a loja de teste (Merchant ID 4417280) |
| Eventos | **Webhook** |

O app de teste ("Teste (C)") não aparece na lista, e isso é normal. O iFood liga esse app sozinho à loja de teste e usa ele para gerar os pedidos. É com as chaves dele que o Fome Play funciona hoje. No relatório final ele aparece como "App de Testes".

O Fome Play recebe os eventos por webhook e, como reserva, consulta o iFood periodicamente (polling). O assistente testa um método por vez. Escolha Webhook.

## As 5 etapas

### 1. Conectividade

- Clique em **Testar conexão**.
- O assistente confere se a loja aparece online no iFood e se o app está autenticado. A loja fica online porque o Fome Play responde 202 ao sinal de presença que o iFood manda a cada 30 segundos.
- **Prints:**
  - o resultado do teste no portal;
  - a tela **Configurações → iFood e 99Food** com a loja vinculada.

### 2. Receber e confirmar pedidos

- Clique em **Gerar pedidos**.
- No Fome Play, os pedidos aparecem no quadro em segundos, com a etiqueta "iFood #…". O Fome Play confirma cada pedido no iFood sozinho: no teste de hoje, a confirmação saiu 1 segundo depois de o pedido chegar.
- Se algum pedido aparecer em **Aguardando aceite**, clique em **Aceitar pedido**.
- Todos os eventos são confirmados de volta ao iFood automaticamente (acknowledgment).
- **Prints:**
  - o quadro com os pedidos em **Recebido**;
  - um cartão com a forma de pagamento (bandeira do cartão), o código de coleta e as observações;
  - em **Logs da API**, as linhas `confirm` (202) de cada pedido;
  - em **Logs da API → Eventos**, os eventos entregues por webhook.

### 3. Cancelamento

- No cartão do pedido que o assistente indicar, clique em **Cancelar pedido**.
- Escolha um motivo da lista (os motivos vêm do próprio iFood) e clique em **Cancelar no iFood**.
- Em segundos o iFood aceita, e o quadro mostra o aviso "Pedido #… do iFood cancelado: <motivo>". O pedido vai para **Cancelado**, que aparece em **Ver entregues, recusados e cancelados**. Se o iFood demorar, o cartão mostra "Cancelamento solicitado ao iFood" enquanto isso.
- **Prints:**
  - a janela com a lista de motivos;
  - o aviso de pedido cancelado;
  - o pedido na coluna **Cancelado**;
  - em **Logs da API**, as linhas `cancellationReasons` (200) e `requestCancellation` (202).

### 4. Despachar

- No pedido indicado, clique em **Iniciar preparo**, depois **Marcar pronto**, depois **Saiu para entrega**. Cada botão abre uma janela de confirmação: clique em **Confirmar atualização**. A estimativa de preparo é opcional.
- Se aparecer a janela **Despachar pedido**, escolha um entregador e confirme.
- **Iniciar preparo** avisa o iFood (startPreparation), **Marcar pronto** avisa que o pedido está pronto (readyToPickup) e **Saiu para entrega** avisa que o pedido saiu (dispatch). O iFood muda o status para DISPATCHED.
- **Prints:**
  - o cartão em **Saiu para entrega**;
  - em **Logs da API**, as linhas `startPreparation`, `readyToPickup` e `dispatch`, todas 202;
  - em **Logs da API → Eventos**, filtrando pelo Order Id, a sequência até DISPATCHED.

### 5. Validar pedidos

- O assistente usa o mesmo pedido da etapa 4. Ele diz que o pedido é de envio imediato e que o iFood muda o status sozinho para CONCLUDED. O que ele quer ver: o Fome Play mostrando o pedido como concluído.
- **Não clique em Confirmar entrega e não precisa de código.** Espere o iFood concluir o pedido, cerca de 20 minutos depois do despacho. O quadro recebe o evento CONCLUDED e passa o pedido para **Entregue**, que aparece em **Ver entregues, recusados e cancelados**.
- O Fome Play chama esse status de **Entregue**; o iFood chama de **Concluído**.
- **Prints:**
  - o pedido na coluna **Entregue**;
  - em **Logs da API → Eventos**, filtrando pelo Order Id, a linha CONCLUDED entregue ao webhook.
- **Código de entrega**, para pedidos reais em que o cliente informa o código: clique em **Confirmar entrega**, digite os 4 dígitos e confirme. Por padrão são os 4 últimos dígitos do telefone da conta iFood do cliente. Código errado: o quadro mostra "Código de entrega incorreto. Confira com o cliente e tente de novo." e deixa digitar de novo.

## Depois do resultado

- **Reprovado:** o relatório diz o que falhou em cada etapa. Me mande o relatório (print ou texto) para eu corrigir. A próxima tentativa só sai 4 horas depois.
- **Aprovado:** a homologação ainda passa pela análise dos especialistas do iFood, e a aprovação chega por e-mail ("Homologação aprovada": o app pode ser usado em produção). A do Fome Play saiu em 22/12/2026. Aí, nesta ordem:
  1. Desvincule a loja de teste do Brasa Burger em **Configurações → iFood e 99Food**. Com as chaves novas ela deixa de funcionar, e o próximo passo explica por que nada deve pedir token antes da loja real autorizar.
  2. Na Vercel, troque `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET` pelas chaves do **Fome Play** e faça o Redeploy. Você cola os valores; eu não vejo nem digito chaves. O `IFOOD_API_URL` não muda. O token do iFood só enxerga as lojas que já tinham autorizado o app quando ele foi emitido, e o Fome Play guarda o token até expirar.
  3. No portal, confirme no app **Fome Play** o webhook `https://fomeplay.com.br/api/marketplaces/ifood/webhook`.
  4. Peça o acesso à loja real: no portal, em **Meus aplicativos → Fome Play → Permissões**, busque a loja pelo ID ou CNPJ e envie a solicitação. No Portal do Parceiro, um usuário com perfil de Dono aprova. Se esse usuário for desativado ou excluído, a integração para e a solicitação precisa ser enviada de novo.
  5. Só depois da aprovação, vincule a loja real em **Configurações → iFood e 99Food**, com o ID longo da loja (tela da loja no Portal do Parceiro). Se o Fome Play disser que ainda não tem acesso, confira a aprovação e tente de novo: nessa hora ele pede um token novo ao iFood. A conferência usa a consulta de eventos (módulo Events), porque o app foi homologado só em Order e Events; o portal marca o módulo Merchant como "Módulo não homologado".

## Conectar iFood (o dono liga a loja sozinho)

Com o app **Fome Play** (centralizado), cada loja nova depende de nós: pedimos o acesso em **Permissões** e o Dono aprova. O **Conectar iFood** tira esse passo. O dono autoriza a loja dele no Portal do Parceiro e cola o código de volta no Fome Play. Isso prova que a pessoa é dona da loja. O ID da loja é público, então só o ID não prova nada.

**O que o código faz** (`src/lib/marketplaces/connect.ts`, rota `/api/restaurants/[id]/marketplaces/connect`, migração `027_marketplace_connect.sql`):

1. Em **Configurações → iFood e 99Food**, o dono clica em **Conectar iFood**. O Fome Play pede ao iFood um código de vínculo, que vale 10 minutos.
2. O dono clica em **Abrir o iFood**, entra com a conta de Dono, confere o código e clica em **Autorizar**. O iFood mostra um código de autorização, que vale 5 minutos. O mesmo pode ser feito em Portal do Parceiro → Serviços e soluções → Integrações → "Ativar aplicativo via código".
3. O dono cola o código e clica em **Concluir**. O Fome Play troca o código pelos tokens do restaurante: o token de acesso vale 3 horas e o de renovação 168 horas.
4. Se o token cobre uma loja só, ela é vinculada na hora, e o vínculo é conferido com o token do próprio restaurante. Se cobre várias lojas, o dono escolhe uma. Se o token não informa a loja, o dono digita o ID.

**Como os tokens ficam guardados:**

- Ficam em `marketplace_credentials`, cifrados com AES-256-GCM. A chave é derivada do `IFOOD_CONNECT_CLIENT_SECRET` e cada valor fica preso ao seu restaurante. Sem essa chave, uma cópia do banco não abre nenhum token. Só o servidor lê a tabela (service role), e a tela recebe apenas o estado: "conectado" ou "conecte de novo".
- As chaves dos apps continuam só na Vercel. O spec diz "nunca no banco" sobre essas chaves, e isso não mudou. O token de cada restaurante precisa ficar no banco porque é dele: o iFood entrega o token uma vez e o Fome Play o renova sozinho.
- O token é renovado só depois que expira ou quando o iFood o recusa (o iFood pede para não renovar antes). Um servidor por vez renova, com uma trava de 20 segundos em `marketplace_claim_credentials`. A consulta a cada 30 segundos (abaixo) mantém o token das lojas conectadas sempre válido.
- Se o dono revogar o app, ou se o iFood recusar a renovação com 400 ou 401, a loja fica "Com erro" com "A autorização do iFood expirou ou foi revogada. Conecte o iFood de novo em Configurações.". Os pedidos desse restaurante esperam e as outras lojas seguem normalmente. Depois de **Conectar o iFood de novo**, o que estava esperando é processado.
- Outras recusas na renovação, como um 403 de firewall ou um 404, não derrubam a conexão: a chamada é repetida mais tarde.
- Se o dono conectar de novo durante uma renovação recusada, vale a conexão nova.
- Se as chaves do app distribuído saírem da Vercel, os restaurantes conectados esperam. Eles nunca passam a usar o token do app Fome Play, que o iFood recusaria para a loja deles.
- Ao conectar de novo com outra conta, o Fome Play não troca a loja vinculada sozinho: se a loja vinculada não estiver na nova autorização, o dono escolhe a loja ou conecta de novo.
- **Desvincular** apaga a autorização do restaurante.
- Trocar o `IFOOD_CONNECT_CLIENT_SECRET` faz todos os restaurantes conectados conectarem de novo. Use o mesmo valor em todo ambiente que usa este banco.
- Os restaurantes que não conectaram continuam com o token do app Fome Play, como hoje.

**Como os pedidos chegam** (`028_ifood_connect_polling.sql`, `029_marketplaces_poll_cron.sql`, rota `/api/cron/marketplaces-poll`):

- O iFood só dá webhook para app centralizado. O portal avisa: "O cadastro e configuração de webhook está disponível somente para aplicativos do tipo Centralizado." Por isso, no Conectar iFood, o Fome Play busca os eventos de cada restaurante conectado a cada 30 segundos (polling), com o token do próprio restaurante.
- Essa consulta também deixa a loja aberta no iFood: a loja fica online enquanto o polling continua a cada 30 segundos e fica offline quando ele para.
- Cada consulta grava os eventos novos, cria os pedidos, envia a confirmação dos pedidos com aceite automático e faz o ack dos eventos processados. Um restaurante é consultado no máximo uma vez a cada 20 segundos, mesmo com chamadas sobrepostas.
- Se o iFood responder que a loja não está mais na autorização (403 com `unauthorizedMerchants`), o Fome Play para de consultar essa loja na hora e a loja fica "Com erro" pedindo para conectar de novo. Consultar várias vezes uma loja sem autorização é infração no iFood e pode bloquear o app. Outro 403, como o de um firewall, não derruba a conexão.
- O Supabase Cron chama a rota a cada 30 segundos, e só enquanto há restaurante conectado. Se o job parar, a conferência de 5 minutos assume os pedidos, mas a loja aparece fechada no iFood nesse meio-tempo.
- Os restaurantes que usam o app Fome Play seguem pelo webhook, como hoje. O webhook aceita só a assinatura do app Fome Play.

**Para ligar, nesta ordem:**

1. App distribuído: criado em 22/12 no portal de desenvolvedores, **Fome Play Conectar** (categoria PDV, módulos Order, Events e Merchant, não listado). Um app centralizado aprovado não vira distribuído, então ele tem homologação própria. Fica "Em desenvolvimento" até a homologação, e só depois o iFood mostra as credenciais dele: "Esse módulo requer a homologação do aplicativo para somente depois disponibilizar as credenciais."
2. Aplicar no Supabase, antes das chaves e nesta ordem: `027_marketplace_connect.sql`, `028_ifood_connect_polling.sql` e `029_marketplaces_poll_cron.sql`. A 029 usa o segredo `cron_secret` do Vault, o mesmo da 025. Se as chaves entrarem antes da 027, os pedidos seguem com o token do app, mas o botão **Conectar iFood** dá erro.
3. Para a homologação, criar na Vercel `IFOOD_CONNECT_CLIENT_ID` e `IFOOD_CONNECT_CLIENT_SECRET` com as chaves do app de teste distribuído (**Teste (D)**) e fazer o Redeploy. Foi assim na primeira homologação, com o Teste (C). Você cola os valores; eu não vejo nem digito chaves. Com as duas preenchidas, o botão aparece em Configurações para os restaurantes do plano Profissional. Com as chaves de teste, ele só funciona com a loja de teste. Sem elas, nada muda.
4. Conectar a loja de teste pelo **Conectar iFood** e conferir um pedido no quadro. Conferir no editor SQL que o job chama a rota: `select status_code, created from net._http_response order by created desc limit 5` deve mostrar `200` a cada 30 segundos. Sem SQL: no portal de desenvolvedores, **Logs da API** mostra o app de teste em `events:polling` a cada 30 segundos (204 quando não há evento). Os logs atrasam 1 a 2 minutos, e o filtro Path aceita curinga, como `/order/v1.0/orders/<id>/*`. Feito em 22/12 (ver a tabela abaixo).
5. Rodar o assistente de homologação do **Fome Play Conectar**: módulos Order e Events, a loja de teste e Events: **Polling**. O iFood confere o polling a cada 30 segundos com o header `x-polling-merchants` e o ack depois de cada resposta 200. Uma tentativa a cada 4 horas, e só o dono do app inicia. Feito em 22/12 às 23:39: **100% de sucesso, 6 de 6 itens**. Falta a análise dos especialistas, que chega por e-mail.
6. Depois da aprovação, trocar `IFOOD_CONNECT_CLIENT_ID` e `IFOOD_CONNECT_CLIENT_SECRET` pelas chaves do Fome Play Conectar e fazer o Redeploy. Com o segredo novo, a loja de teste precisa conectar de novo.

## O que já foi conferido na loja de teste (22/12)

| Teste | Pedido | Resultado |
|---|---|---|
| Pedido completo de entrega própria | #298 | Confirmar (202), iniciar preparo (202), pronto (202) e despacho (202). Os eventos PLACED, CONFIRMED, DELIVERY_DROP_CODE_REQUESTED, PREPARATION_STARTED, READY_TO_PICKUP e DISPATCHED foram entregues ao webhook. O pedido foi concluído pelo iFood cerca de 20 minutos depois do despacho. |
| Cancelamento | #299 | Motivos carregados do iFood. O iFood aceitou o pedido de cancelamento (com `cancellationCode`) e mandou CANCELLATION_REQUESTED e CANCELLED às 10:16. O pedido foi para Cancelado. |
| Código errado | #298 | O iFood respondeu 400, e o quadro fechava a janela com "A plataforma recusou a operação". Corrigido em 2afdd1e: agora o quadro avisa "Código de entrega incorreto" e deixa digitar de novo. Os testes cobrem a correção, mas ela ainda não foi repetida ao vivo, porque o iFood concluiu o #298 antes. |
| Assistente de homologação (Webhook, Order + Events) | #300 a #303 | Finalizado em 22/12 às 11:10: **100% de sucesso, 6 de 6 itens**. Cancelado o 7260 (#302), despachado o 7364 (#301); o iFood concluiu o 7364 às 10:46, 3 minutos depois do despacho. O quadro aberto em segundo plano só mostrou o #301 em Entregue depois de recarregar (ver "Quadro em segundo plano"). |
| Quadro em segundo plano | #304 e #305 | Causa do #301 parado: o tempo real do Supabase pode parar de entregar sem dar erro. O quadro aberto havia 40 minutos continuava "conectado", mas não recebeu o #304, que uma aba nova recebeu na hora. E a aba escondida pulava a consulta de 15 s. Corrigido em 681550b: o quadro consulta também em segundo plano (o navegador estica para cerca de 1 minuto), e o aviso de pedido novo depende disso. Conferido no ar simulando a aba escondida: o quadro seguiu buscando a cada 15 s. |
| Pedido desatualizado | #298 | O iFood concluiu o pedido enquanto a janela do código estava aberta. A rota recusou a ação, o que está certo, mas mostrou uma mensagem genérica. Corrigido em 8bc79dd: agora avisa "Este pedido já foi atualizado pela plataforma ou por outra pessoa. A lista foi atualizada." e recarrega a lista. Ainda não foi repetido ao vivo. |
| Conectar iFood (app de teste Teste (D)) | #307 | Loja de teste conectada em 22/12 às 21:27. O pedido chegou pelo polling uns 50 s depois de gerado e foi confirmado (202) em 3 s. Cada clique em **Conectar iFood** troca o código guardado no servidor, então o código de autorização de um código de vínculo anterior é recusado com "O iFood não aceitou este código de autorização". |
| Assistente de homologação do Fome Play Conectar (Polling, Order + Events) | #308 a #311 | Finalizado em 22/12 às 23:39: **100% de sucesso, 6 de 6 itens**. Os 4 pedidos chegaram no poll seguinte e foram confirmados (202) em até 5 s. Cancelado o 5508 (#309): motivos 200, pedido de cancelamento 202, e o CANCELLED chegou no poll seguinte. Despachado o 5832 (#311): iniciar preparo, pronto e despacho 202. O iFood concluiu o 5832 às 23:33, 3 minutos depois do despacho, e o quadro mostrou Entregue sem pedir o código do cliente. |

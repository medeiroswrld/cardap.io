# Homologação do iFood: roteiro

Assistente do Portal do Desenvolvedor do iFood para os módulos **Order** e **Events**, conferido em 22/12/2026 com os "Critérios de homologação" da documentação oficial. Este roteiro detalha o último item da seção do iFood em [piloto.md](piloto.md).

- **Quem faz:** só o dono do app, ou seja, a conta que criou o **Fome Play** no portal.
- **Tentativas:** uma a cada 4 horas por app. Se reprovar, a próxima tentativa só sai 4 horas depois.
- **Prints:** cada etapa aceita até 5. No Mac, Cmd+Shift+4 tira o print de uma área da tela.
- **Duração:** uns 40 minutos.

## Antes de começar

1. Abra o Fome Play no restaurante de teste (Brasa Burger), na seção **Pedidos**.
2. Em **Configurações → iFood e 99Food**, confira se aparece "Loja 4417280 · Vinculada".
3. Confira se não há pedido de teste do iFood aberto no quadro. Hoje não há: o #297 e o #298 foram entregues e o #299, cancelado.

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
  - um cartão com a forma de pagamento (bandeira do cartão), o código de coleta e as observações.

### 3. Cancelamento

- No cartão do pedido que o assistente indicar, clique em **Cancelar pedido**.
- Escolha um motivo da lista (os motivos vêm do próprio iFood) e clique em **Cancelar no iFood**.
- O cartão mostra "Cancelamento solicitado ao iFood". Em segundos o pedido vai para **Cancelado**, que aparece em **Ver entregues, recusados e cancelados**.
- **Prints:**
  - a janela com a lista de motivos;
  - o cartão com "Cancelamento solicitado ao iFood";
  - o pedido na coluna **Cancelado**.

### 4. Despachar

- No pedido indicado, clique em **Iniciar preparo**, depois **Marcar pronto**, depois **Saiu para entrega**.
- Se aparecer a janela **Despachar pedido**, escolha um entregador e confirme.
- **Marcar pronto** avisa o iFood que o pedido está pronto (readyToPickup). **Saiu para entrega** avisa que o pedido saiu (dispatch), e o iFood muda o status para DISPATCHED.
- **Prints:**
  - o cartão em **Pronto**;
  - o cartão em **Saiu para entrega**.

### 5. Conclusão

- No pedido indicado, clique em **Confirmar entrega**.
- Digite o **código de entrega do cliente** e clique em **Confirmar atualização**. O iFood confere o código e conclui o pedido, e o quadro passa o pedido para **Entregue**.
- **De onde vem o código:**
  - Por padrão, o código são os 4 últimos dígitos do telefone cadastrado na conta iFood do cliente, que pode trocar o código no app.
  - No pedido de teste, o cliente é o "Usuário de testes" do portal, em **Pedidos de teste**, ou seja, você. Tente os 4 últimos dígitos do telefone dessa conta.
  - O código não vem no pedido. O código de coleta e o número "ID" do telefone não servem: já testei os dois.
- **Código errado:** o quadro mostra "Código de entrega incorreto. Confira com o cliente e tente de novo." e deixa digitar de novo.
- **Sem o código:** o iFood conclui o pedido de teste sozinho, cerca de 20 minutos depois do despacho (foi o que aconteceu hoje com o #298), e o quadro acompanha. Não sei se o assistente aceita essa conclusão automática, então tente o código primeiro. Se precisar esperar, só valide a etapa depois que o pedido estiver em **Entregue**.
- **Prints:**
  - a janela de **Confirmar entrega** com o campo do código;
  - o pedido em **Entregue**.

## Depois do resultado

- **Reprovado:** o relatório diz o que falhou em cada etapa. Me mande o relatório (print ou texto) para eu corrigir. A próxima tentativa só sai 4 horas depois.
- **Aprovado:** a homologação ainda passa pela análise dos especialistas do iFood. Depois disso, o iFood libera as chaves do app de produção. Aí:
  1. Na Vercel, troque `IFOOD_CLIENT_ID` e `IFOOD_CLIENT_SECRET` pelas chaves do **Fome Play**. Você cola os valores; eu não vejo nem digito chaves.
  2. No portal, confirme no app **Fome Play** o webhook `https://fomeplay.com.br/api/marketplaces/ifood/webhook`.
  3. Vincule as lojas reais em **Configurações → iFood e 99Food**.

## O que já foi conferido na loja de teste (22/12)

| Teste | Pedido | Resultado |
|---|---|---|
| Pedido completo de entrega própria | #298 | Confirmar (202), iniciar preparo (202), pronto (202) e despacho (202). Os eventos PLACED, CONFIRMED, DELIVERY_DROP_CODE_REQUESTED, PREPARATION_STARTED, READY_TO_PICKUP e DISPATCHED foram entregues ao webhook. O pedido foi concluído pelo iFood cerca de 20 minutos depois do despacho. |
| Cancelamento | #299 | Motivos carregados do iFood. O iFood aceitou o pedido de cancelamento (com `cancellationCode`) e mandou CANCELLATION_REQUESTED e CANCELLED às 10:16. O pedido foi para Cancelado. |
| Código errado | #298 | O iFood respondeu 400, e o quadro fechava a janela com "A plataforma recusou a operação". Corrigido em 2afdd1e: agora o quadro avisa "Código de entrega incorreto" e deixa digitar de novo. Os testes cobrem a correção, mas ela ainda não foi repetida ao vivo, porque o iFood concluiu o #298 antes. |
| Pedido desatualizado | #298 | O iFood concluiu o pedido enquanto a janela do código estava aberta. A rota recusou a ação, o que está certo, mas mostrou uma mensagem genérica. Corrigido em 8bc79dd: agora avisa "Este pedido já foi atualizado pela plataforma ou por outra pessoa. A lista foi atualizada." e recarrega a lista. Ainda não foi repetido ao vivo. |

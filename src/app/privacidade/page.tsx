import Link from "next/link";
export default function Page() {
  return (
    <main className="standalone prose">
      <Link href="/r/demo">← Voltar ao cardápio</Link>
      <h1>Seus dados, com clareza</h1>
      <p>
        Esta é uma demonstração. Nome, telefone, sacola, pedidos e preferências
        são armazenados somente no navegador deste dispositivo. Não informe
        dados pessoais reais para testar.
      </p>
      <h2>Identificação para atendimento</h2>
      <p>
        O nome, WhatsApp e mesa identificam o pedido. Informar um telefone não
        cria uma conta nem libera o histórico de outra pessoa.
      </p>
      <p>
        Em pedidos para entrega, o endereço informado (rua, número, complemento,
        referência e bairro) é usado apenas para entregar o pedido e fica visível
        somente para a equipe do restaurante e para você, neste navegador.
      </p>
      <p>
        O restaurante pode manter o histórico dos seus pedidos e anotações de
        atendimento (como preferências) para atender você melhor. Você pode pedir
        ao restaurante a exclusão desses dados a qualquer momento.
      </p>
      <h2>Pedidos feitos em plataformas de delivery</h2>
      <p>
        Quando o restaurante recebe pedidos do iFood ou do 99Food pelo Fome Play,
        os dados do cliente enviados pela plataforma (nome, telefone, endereço e
        itens com observações) são usados somente para preparar e entregar aquele
        pedido e ficam no histórico de pedidos do restaurante, como os pedidos
        feitos pelo cardápio. O conteúdo completo enviado pela plataforma não é
        guardado no pedido: dele fica só o tipo do pedido. Os avisos recebidos da
        plataforma são apagados em até 7 dias. Esses clientes não entram nos
        contatos do restaurante e não recebem campanhas ou mensagens de WhatsApp.
        Quando o restaurante apaga os dados de um cliente, os pedidos de
        plataforma com o mesmo telefone também perdem nome, telefone, endereço e
        observações.
      </p>
      <h2>Novidades são uma escolha</h2>
      <p>
        A autorização para ofertas é opcional e vem desmarcada. Você pode pedir
        sem aceitá-la. Na demonstração, a revogação está disponível na área de
        gestão, em Contatos; nenhum envio de mensagem está implementado.
      </p>
      <h2>Apagar os dados de demonstração</h2>
      <p>
        Apague os dados deste site nas configurações do seu navegador. Isso
        remove pedidos, sacola, contatos e configurações locais.
      </p>
      <h2>Antes de uma operação real</h2>
      <p>
        O restaurante responsável precisa informar seu canal de privacidade,
        prazos de retenção e procedimentos de atendimento aos titulares. A
        integração conectada não está habilitada nesta demonstração.
      </p>
    </main>
  );
}

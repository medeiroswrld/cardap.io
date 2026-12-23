import { notFound } from "next/navigation";
import Link from "next/link";
import { readCatalog } from "@/lib/catalog";
import { isCatalogSlug } from "@/lib/catalog-cache";
import { OwnThemeFlag } from "@/components/own-theme-flag";
import { MenuThemeScope } from "@/components/menu-theme-scope";
export const dynamic = "force-dynamic";
export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  if (!isCatalogSlug(slug)) notFound();
  const catalog = await readCatalog(slug);
  if (!catalog) notFound();
  const r = catalog.restaurant;
  return (
    <main className="standalone">
      <OwnThemeFlag theme={r.menu_theme} />
      <MenuThemeScope theme={r.menu_theme} />
      <Link href={`/r/${slug}`}>Voltar ao cardápio</Link>
      <h1>Privacidade no {r.name}</h1>
      <p>
        Nome, telefone, mesa e itens são usados para preparar e atender o
        pedido. O telefone informado não é verificado.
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
      <h2>Pagamento pelo cardápio</h2>
      <p>
        Quando o restaurante recebe por uma conta de pagamento conectada (hoje,
        o Mercado Pago), o número e o valor do pedido são enviados a ela para
        gerar o Pix e confirmar o pagamento. Seu nome, telefone e endereço não
        são enviados. Os dados do pagamento que você faz no app do seu banco
        ficam com o banco e com essa conta, conforme as regras deles.
      </p>
      <p>
        Quando o restaurante aceita cartão pelo cardápio, você paga na página do
        Mercado Pago, que recebe também seu nome, telefone e e-mail, exigidos
        para processar o cartão. Os dados do cartão são digitados somente lá:
        nem o Fome Play nem o restaurante os recebem. O e-mail é usado apenas
        para esse pagamento.
      </p>
      <h2>Ofertas são opcionais</h2>
      <p>
        A autorização de marketing é separada do pedido. A equipe registra a
        escolha e pode revogá-la a seu pedido. Informar novamente um telefone
        não modifica uma preferência já registrada.
      </p>
      <h2>Armazenamento e acesso</h2>
      <p>
        A sacola fica neste navegador. Um cookie de sessão com duração de até 12
        horas protege o acesso aos seus pedidos. Os pedidos e contatos ficam no
        banco de dados do restaurante. A equipe autorizada tem acesso conforme
        sua função.
      </p>
      <h2>Curtidas e comentários</h2>
      <p>
        Curtidas e comentários são opcionais e não exigem um pedido. São vinculados
        à sessão deste navegador, com duração de até 12 horas. Os
        comentários aparecem publicamente no cardápio sem seu nome ou telefone.
        Você pode editar ou remover sua avaliação neste navegador enquanto a
        sessão estiver válida. Depois disso, solicite a alteração à equipe pelo
        contato abaixo. O restaurante pode ocultar comentários e desativar as
        interações. O convite para avaliar no Google abre um serviço
        externo; nenhum comentário do cardápio é publicado lá automaticamente.
      </p>
      <h2>Localização do entregador</h2>
      <p>
        Nos restaurantes com o plano Profissional (ou Agência), o aplicativo do
        entregador envia a localização do celular dele, e somente durante uma
        entrega: do toque em &quot;Saí&quot; até a última entrega da saída. Fora
        disso nada é coletado. A equipe do restaurante vê a posição e o trajeto
        no mapa. Você vê apenas o primeiro nome do entregador e a posição
        mais recente dele, e somente enquanto o seu pedido estiver saindo para
        entrega; depois da entrega a posição deixa de aparecer. Os pontos de
        localização são apagados automaticamente após 30 dias. Sua localização
        não é coletada.
      </p>
      <h2>Fale com o restaurante</h2>
      <p>
        Para solicitar acesso, correção, exclusão dos seus dados ou revogação de
        ofertas:{" "}
        {r.privacy_email ? (
          <a href={`mailto:${r.privacy_email}`}>{r.privacy_email}</a>
        ) : (
          r.phone || "procure a equipe no estabelecimento"
        )}
        .
      </p>
    </main>
  );
}

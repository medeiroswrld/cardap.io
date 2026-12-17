import { existsSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "App do entregador · Fome Play" };
// The APK is dropped into public/ by a release step: look for it on every request.
export const dynamic = "force-dynamic";

const APK_PATH = "/downloads/fomeplay-entregador.apk";

export default function Page() {
  const hasApk = existsSync(path.join(process.cwd(), "public", APK_PATH));
  return (
    <main className="standalone prose">
      <h1>App do entregador</h1>
      <p>
        Veja as entregas que o restaurante passou para você, abra o endereço no Maps ou no Waze, ligue
        para o cliente e marque quando entregar. Não precisa criar conta: o restaurante gera um código de
        6 números e você digita no app.
      </p>

      <h2>Android</h2>
      {hasApk ? (
        <p>
          <a className="button button-primary" href={APK_PATH} download>
            Baixar o app para Android
          </a>
        </p>
      ) : (
        <p>O app para Android ainda não está disponível. Enquanto isso, use o link para iPhone abaixo, que funciona em qualquer celular.</p>
      )}
      <ol>
        <li>Toque em baixar e abra o arquivo quando o download terminar.</li>
        <li>Se o Android avisar sobre apps de fontes desconhecidas, permita só para o seu navegador.</li>
        <li>Abra o app, digite o código de 6 números que o restaurante mostrou e toque em Conectar.</li>
      </ol>

      <h2>iPhone</h2>
      <p>
        <Link className="button button-primary" href="/e">
          Abrir minhas entregas no iPhone
        </Link>
      </p>
      <p>
        No iPhone você usa o site, não um app. Deixe esta tela aberta durante a entrega para o restaurante
        acompanhar o trajeto.
      </p>

      <h2>Privacidade</h2>
      <ul>
        <li>
          <strong>O que coletamos:</strong> a sua localização.
        </li>
        <li>
          <strong>Quando:</strong> só depois que você toca em Saí e até a última entrega da saída. Fora
          disso, nada.
        </li>
        <li>
          <strong>Quem vê:</strong> a equipe do restaurante. O cliente vê o seu primeiro nome e onde você
          está, só durante a entrega dele.
        </li>
        <li>
          <strong>Por quanto tempo:</strong> 30 dias. Depois o trajeto é apagado.
        </li>
        <li>Se perder o celular, o restaurante desconecta o aparelho e o acesso acaba na hora.</li>
      </ul>
    </main>
  );
}

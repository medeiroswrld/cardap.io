# Fome Play Entregador (Android)

App Expo (React Native + TypeScript) do motoboy: parear com o restaurante, ver as entregas e enviar a localização em segundo plano (tela apagada) enquanto a saída está em rota.

- API: `extra.apiUrl` em `app.json` (padrão `https://cardap-io-lilac.vercel.app`).
- Pacote Android: `br.com.fomeplay.entregador`.
- O QR do dono contém só os 6 números do código.
- Token do pareamento: `expo-secure-store`. Fila de pontos: arquivo JSON local (até 500 pontos, descarta os mais antigos).

## Desenvolvimento

```bash
cd entregador-app
npm install
npx jest            # testes da fila e do mapeamento de status HTTP
npx tsc --noEmit
npx expo-doctor
```

Localização em segundo plano não funciona no Expo Go: use um build (abaixo) ou um development build.

## Gerar o APK (conta Expo do dono)

Não foi executado nesta etapa: exige login na conta Expo.

```bash
npm install -g eas-cli
cd entregador-app
eas login
eas init                              # na primeira vez: cria o projeto e grava o projectId no app.json
eas build -p android --profile preview   # APK para instalar por link
```

Ao terminar, o EAS mostra a URL do build (https://expo.dev/accounts/<conta>/projects/fomeplay-entregador/builds/...). Baixe o `.apk` por ela.

Para outra API (ex.: teste), altere `extra.apiUrl` em `app.json` antes do build.

Loja: `eas build -p android --profile production` gera um AAB.

## Publicar o APK

Só depois do teste manual passar (`docs/piloto.md`, seção "Teste manual do app do motoboy"): copiar o APK para `public/downloads/fomeplay-entregador.apk` no site.

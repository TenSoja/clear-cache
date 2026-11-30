# Testes

Lint do AMO e testes de ponta a ponta num Firefox de verdade (headless). Os testes
instalam a extensão como temporária, clicam no botão da barra, usam o F9 e o menu de
contexto, e conferem o que foi apagado: cache (contando downloads de um recurso),
cookies do site e do domínio pai, localStorage, badges `✓`/`!` e notificações.

## Requisitos

- Node.js 20+
- Firefox 140+ e [geckodriver](https://github.com/mozilla/geckodriver/releases) no `PATH`
  (ou nas variáveis `FIREFOX_BIN` e `GECKODRIVER`)
- `zip`

## Rodar

```bash
cd tests
npm install
npm run lint
npm test
```

Com binários fora do `PATH`:

```bash
FIREFOX_BIN=/caminho/firefox GECKODRIVER=/caminho/geckodriver npm test
```

Para testar outra cópia da extensão (por exemplo, uma versão antiga), use `EXT_DIR=/caminho`.

Nenhum site real é acessado: o Firefox do teste usa um servidor local como proxy, que
responde como `www.cc-test.example`, `api.cc-test.example` e `other-site.example`.

A pasta `tests/` não entra no pacote (`web-ext-config.mjs` a ignora no `web-ext build`).

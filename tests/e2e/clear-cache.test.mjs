// Testes de ponta a ponta: carregam a extensão num Firefox headless de verdade,
// clicam no botão da barra e conferem o que foi apagado.
//
// Como rodar: veja tests/README.md

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Builder, By, Key } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";

const EXT_DIR = process.env.EXT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_ID = "clearcache@michel.de.almeida";
const WIDGET_ID = "clearcache_michel_de_almeida-browser-action";
const BUTTON = `#${WIDGET_ID} .unified-extensions-item-action-button`;

const SITE = "www.cc-test.example";
const PARENT = "cc-test.example";
const SIBLING = "api.cc-test.example";
const OTHER = "other-site.example";

let driver;
let server;
let port;
let extBase;
let controlTab;
let siteTab;
let resourceHits = 0;

// ---------- servidor HTTP local ----------

function startServer() {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/res.js") {
      resourceHits++;
      res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "max-age=3600" });
      res.end("window.resLoaded = true;");
      return;
    }
    const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
    if (url.pathname === "/set-cookie") {
      const name = url.searchParams.get("name");
      const domain = url.searchParams.get("domain");
      headers["Set-Cookie"] = `${name}=1; Path=/; Max-Age=3600${domain ? `; Domain=${domain}` : ""}`;
    }
    res.writeHead(200, headers);
    res.end(`<!doctype html><title>t</title><script src="/res.js"></script><p>${url.pathname}</p>`);
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    port = server.address().port;
    resolve();
  }));
}

const siteUrl = (host, p = "/") => `http://${host}${p}`;

// ---------- helpers do navegador ----------

async function inChrome(fn) {
  await driver.setContext(firefox.Context.CHROME);
  try {
    return await fn();
  } finally {
    await driver.setContext(firefox.Context.CONTENT);
  }
}

// Executa código com as APIs da extensão (na aba de controle) e volta para a aba do site
async function ext(script, ...args) {
  await driver.switchTo().window(controlTab);
  const result = await driver.executeAsyncScript(`
    const done = arguments[arguments.length - 1];
    (async () => { ${script} })().then(done, e => done({ __error: String(e) }));
  `, ...args);
  await driver.switchTo().window(siteTab);
  if (result && result.__error) {
    throw new Error(result.__error);
  }
  return result;
}

async function setSettings(settings) {
  await ext(`
    await browser.storage.local.clear();
    await browser.storage.local.set(arguments[0]);
    for (const n of Object.keys(await browser.notifications.getAll())) {
      await browser.notifications.clear(n);
    }
  `, settings);
}

const getNotifications = () => ext(`return Object.values(await browser.notifications.getAll()).map(n => n.message);`);

// Badge como aparece no botão da barra (não o valor guardado na API)
const getBadge = () => inChrome(() => driver.executeScript(
  `return document.querySelector(arguments[0])?.getAttribute("badge") || "";`, BUTTON));

async function waitForBadge(expected, timeout = 5000) {
  const start = Date.now();
  let badge;
  while (Date.now() - start < timeout) {
    badge = await getBadge();
    if (badge === expected) {
      return Date.now() - start;
    }
    await driver.sleep(50);
  }
  assert.fail(`badge esperado ${JSON.stringify(expected)}, ficou ${JSON.stringify(badge)}`);
}

async function clickToolbarButton() {
  await driver.switchTo().window(siteTab);
  await inChrome(() => driver.findElement(By.css(BUTTON)).click());
}

const getCookies = () => inChrome(() => driver.executeScript(`
  return Services.cookies.cookies
    .filter(c => c.host.includes(".example"))
    .map(c => c.host.replace(/^\\./, "") + ":" + c.name)
    .sort();
`));

async function setCookie(host, name, domain) {
  await driver.get(siteUrl(host, `/set-cookie?name=${name}${domain ? `&domain=${domain}` : ""}`));
}

async function setLocalStorage(host, value) {
  await driver.get(siteUrl(host));
  await driver.executeScript(`localStorage.setItem("k", arguments[0]);`, value);
}

async function getLocalStorage(host) {
  await driver.get(siteUrl(host));
  return driver.executeScript(`return localStorage.getItem("k");`);
}

// ---------- ciclo de vida ----------

before(async () => {
  await startServer();

  const xpi = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-xpi-")), "clear-cache.xpi");
  execFileSync("zip", ["-qr", xpi, "manifest.json", "background.js", "options", "icons", "_locales"], { cwd: EXT_DIR });

  const options = new firefox.Options()
    .addArguments("-headless")
    // Todo o tráfego HTTP vai para o servidor local, que finge ser os sites de teste.
    // Assim as URLs ficam sem porta: o Firefox não apaga localStorage por hostname
    // quando a origem tem porta (ex.: localhost:3000).
    .setPreference("network.proxy.type", 1)
    .setPreference("network.proxy.http", "127.0.0.1")
    .setPreference("network.proxy.http_port", port)
    .setPreference("network.proxy.no_proxies_on", "")
    .setPreference("browser.cache.check_doc_frequency", 3)
    // No headless o backend do sistema não guarda notificações; o do Firefox guarda
    .setPreference("alerts.useSystemBackend", false);
  if (process.env.FIREFOX_BIN) {
    options.setBinary(process.env.FIREFOX_BIN);
  }
  const service = new firefox.ServiceBuilder(process.env.GECKODRIVER || undefined)
    .addArguments("--allow-system-access");

  driver = await new Builder().forBrowser("firefox").setFirefoxOptions(options).setFirefoxService(service).build();
  await driver.installAddon(xpi, true);

  extBase = await inChrome(() => driver.executeScript(`
    CustomizableUI.addWidgetToArea(arguments[0], CustomizableUI.AREA_NAVBAR);
    return WebExtensionPolicy.getByID(arguments[1]).getURL("");
  `, WIDGET_ID, EXT_ID));

  controlTab = await driver.getWindowHandle();
  await driver.get(extBase + "options/options.html");
  await driver.switchTo().newWindow("tab");
  siteTab = await driver.getWindowHandle();
});

after(async () => {
  await driver?.quit();
  server?.close();
});

beforeEach(async () => {
  // Espera o badge de um teste anterior sumir
  await waitForBadge("", 8000);
  await ext(`await browser.browsingData.remove({}, { cache: true, cookies: true, localStorage: true });`);
  resourceHits = 0;
});

// ---------- testes ----------

test("limpeza global: apaga o cache de verdade e mostra ✓ que some sozinho", async () => {
  await setSettings({ dataTypes: ["cache"], reload: false, currentTabOnly: false });

  await driver.get(siteUrl(SITE, "/page"));
  await driver.get(siteUrl(SITE, "/page"));
  assert.equal(resourceHits, 1, "o recurso deveria vir do cache na segunda visita");

  await clickToolbarButton();
  await waitForBadge("✓");
  const goneAfter = await waitForBadge("");
  assert.ok(goneAfter > 1000, `o ✓ sumiu cedo demais (${goneAfter} ms)`);

  await driver.get(siteUrl(SITE, "/page"));
  assert.equal(resourceHits, 2, "depois da limpeza o recurso deveria ser baixado de novo");

  assert.deepEqual(await getNotifications(), [], "sucesso não deve gerar notificação por padrão");
});

test("limpeza global com 'recarregar aba' recarrega a aba ativa", async () => {
  await setSettings({ dataTypes: ["cache"], reload: true, currentTabOnly: false });
  await driver.get(siteUrl(SITE, "/page"));
  await driver.executeScript(`window.marker = 42;`);

  await clickToolbarButton();
  await waitForBadge("✓");
  await driver.wait(async () => (await driver.executeScript(`return window.marker;`)) !== 42, 5000);
  assert.equal(await driver.executeScript(`return window.resLoaded;`), true);
});

test("'Site data only' apaga cookies do domínio pai (#38) e preserva outros sites", async () => {
  await setSettings({ dataTypes: ["cookies", "localStorage"], reload: false, currentTabOnly: true });

  await setCookie(SITE, "host_only");
  await setCookie(SITE, "parent_domain", PARENT);
  await setCookie(SIBLING, "sibling_only");
  await setCookie(OTHER, "other_site");
  await setLocalStorage(SITE, "site");
  await setLocalStorage(OTHER, "other");

  assert.deepEqual(await getCookies(), [
    `${SIBLING}:sibling_only`,
    `${PARENT}:parent_domain`,
    `${OTHER}:other_site`,
    `${SITE}:host_only`
  ].sort());

  await driver.get(siteUrl(SITE, "/page"));
  await clickToolbarButton();
  await waitForBadge("✓");

  assert.deepEqual(await getCookies(), [`${SIBLING}:sibling_only`, `${OTHER}:other_site`].sort(),
    "devem sumir os cookies da aba e do domínio pai, e só eles");
  assert.equal(await getLocalStorage(SITE), null, "localStorage do site deveria ter sido apagado");
  assert.equal(await getLocalStorage(OTHER), "other", "localStorage de outro site não pode ser apagado");
});

test("opção 'Também notificar quando a limpeza der certo' mostra a notificação (#39)", async () => {
  await setSettings({ dataTypes: ["cache"], reload: false, currentTabOnly: false, notifySuccess: true });
  await driver.get(siteUrl(SITE, "/page"));

  await clickToolbarButton();
  await waitForBadge("✓");
  await driver.wait(async () => (await getNotifications()).length > 0, 5000);
  assert.deepEqual(await getNotifications(), ["The cache has been successfully cleared."]);
});

test("ação bloqueada ('Site data only' só com cache) mostra ! e não ✓", async () => {
  await setSettings({ dataTypes: ["cache"], reload: false, currentTabOnly: true, notification: true });
  await driver.get(siteUrl(SITE, "/page"));

  await clickToolbarButton();
  await waitForBadge("!");
  await driver.wait(async () => (await getNotifications()).length > 0, 5000);
  assert.match((await getNotifications())[0], /cannot be cleared for a single site/);
});

test("página sem site (about:blank) com 'Site data only' mostra !", async () => {
  await setSettings({ dataTypes: ["cookies"], reload: false, currentTabOnly: true });
  await driver.get("about:blank");

  await clickToolbarButton();
  await waitForBadge("!");
});

test("atalho F9 limpa e mostra ✓", async () => {
  await setSettings({ dataTypes: ["cache"], reload: false, currentTabOnly: false });
  await driver.get(siteUrl(SITE, "/page"));

  await inChrome(() => driver.actions().sendKeys(Key.F9).perform());
  await waitForBadge("✓");
});

test("menu de contexto 'Limpar cache e recarregar' limpa, recarrega e mostra ✓", async () => {
  await setSettings({ dataTypes: ["cache"], reload: false, currentTabOnly: false });
  await driver.get(siteUrl(SITE, "/page"));
  await driver.executeScript(`window.marker = 42;`);

  await inChrome(async () => {
    const button = await driver.findElement(By.css(BUTTON));
    await driver.actions().contextClick(button).perform();
    const item = await driver.wait(async () => {
      const items = await driver.findElements(By.css(`menuitem[label="Clear cache and reload page"]`));
      for (const i of items) {
        if (await i.isDisplayed()) return i;
      }
      return null;
    }, 5000);
    await item.click();
  });

  await waitForBadge("✓");
  await driver.wait(async () => (await driver.executeScript(`return window.marker;`)) !== 42, 5000);
});

test("página de opções salva a nova opção de notificar sucesso", async () => {
  await setSettings({});
  await driver.switchTo().window(controlTab);
  await driver.get(extBase + "options/options.html");

  const checkbox = await driver.findElement(By.id("notifySuccess"));
  assert.equal(await checkbox.isSelected(), false, "deve vir desligada");
  const label = await driver.findElement(By.css('label[for="notifySuccess"] strong')).getText();
  assert.equal(label, "Also notify when clearing succeeds");

  await checkbox.click();
  await driver.findElement(By.id("save-button")).click();
  await driver.switchTo().window(siteTab);
  await driver.wait(async () => (await ext(`return (await browser.storage.local.get("notifySuccess")).notifySuccess;`)) === true, 3000);
});

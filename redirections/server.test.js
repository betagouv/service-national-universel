const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { DOMAINES, creerServeur, lireConfig } = require("./server.js");

const MINUIT = Date.UTC(2026, 11, 31, 23, 0, 0); // 1er janvier 2027, 00h00 à Paris
let maintenant;
let site;
let serveur;

const ecouter = (s) => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok(s.address().port)));

// http.request et non fetch : fetch interdit de choisir l'en-tête Host.
const appeler = (host, path = "/", { method = "GET", headers = {}, corps } = {}) =>
  new Promise((ok, ko) => {
    const req = http.request({ host: "127.0.0.1", port: serveur.address().port, path, method, headers: { host, ...headers } }, (res) => {
      let texte = "";
      res.on("data", (d) => (texte += d));
      res.on("end", () => ok({ statut: res.statusCode, enTetes: res.headers, texte }));
    });
    req.on("error", ko);
    req.end(corps);
  });

before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === "/refus") return res.writeHead(301, { Location: "/refus/" }).end();
    let corps = "";
    req.on("data", (d) => (corps += d));
    req.on("end", () => res.writeHead(200, { "X-Site": "actuel", "Content-Type": "text/html", "Cache-Control": "max-age=86400" }).end(`${req.method} ${req.url} ${req.headers.host} ${corps}`));
  });
  const relais = `http://127.0.0.1:${await ecouter(site)}`;
  serveur = creerServeur(lireConfig({ RELAIS_WWW: relais, RELAIS_MONCOMPTE: relais, RELAIS_ADMIN: relais }, 0), () => maintenant);
  await ecouter(serveur);
});
after(() => {
  serveur.close();
  site.close();
});

test("avant minuit, heure de Paris, les sites actuels sont servis", async () => {
  maintenant = MINUIT - 1;
  for (const domaine of Object.keys(DOMAINES)) {
    const { statut, enTetes, texte } = await appeler(domaine, "/auth?x=1", { method: "POST", corps: "bonjour" });
    assert.equal(statut, 200);
    assert.equal(enTetes["x-site"], "actuel");
    assert.equal(enTetes["cache-control"], "no-cache"); // sinon la page resterait en cache après minuit
    assert.equal(texte, `POST /auth?x=1 127.0.0.1:${site.address().port} bonjour`);
  }
});

test("avant minuit, une redirection interne reste sur le domaine public", async () => {
  maintenant = MINUIT - 1;
  assert.equal((await appeler("www.snu.gouv.fr", "/refus")).enTetes.location, "https://www.snu.gouv.fr/refus/");
});

test("à minuit pile, chaque domaine redirige vers sa destination, quelle que soit la page", async () => {
  maintenant = MINUIT;
  const attendu = {
    "www.snu.gouv.fr": "https://api.api-engagement.beta.gouv.fr/r/campaign/81ab9bcb-0af7-4dc2-82b0-d809b1474af1",
    "moncompte.snu.gouv.fr": "https://api.api-engagement.beta.gouv.fr/r/campaign/5eae0e97-7a3e-463c-bdf0-60b44dfd64d0",
    "admin.snu.gouv.fr": "https://www.jeveuxaider.gouv.fr/inscription/responsable",
  };
  for (const [domaine, destination] of Object.entries(attendu)) {
    for (const page of ["/", "/une/page?token=secret"]) {
      const { statut, enTetes } = await appeler(domaine, page);
      assert.equal(statut, 302);
      assert.equal(enTetes.location, destination);
      assert.equal(enTetes["cache-control"], "no-store");
    }
  }
});

test("le domaine est reconnu en majuscules, avec un port, ou via X-Forwarded-Host", async () => {
  maintenant = MINUIT;
  assert.equal((await appeler("WWW.snu.gouv.fr:443")).statut, 302);
  assert.equal((await appeler("origine.interne", "/", { headers: { "X-Forwarded-Host": "admin.snu.gouv.fr" } })).statut, 302);
});

test("un domaine inconnu n'est ni relayé ni redirigé", async () => {
  maintenant = MINUIT;
  assert.equal((await appeler("exemple.fr")).statut, 404);
  assert.equal((await appeler("constructor")).statut, 404);
  assert.equal((await appeler("app.cleverapps.io", "/sante")).texte, "redirection\n");
});

test("avant minuit, un site actuel injoignable donne une 502 et le serveur tient", async () => {
  const url = new URL("http://127.0.0.1:1");
  const isole = creerServeur({ bascule: MINUIT, relais: { "www.snu.gouv.fr": url } }, () => MINUIT - 1);
  const port = await ecouter(isole);
  const statut = await new Promise((ok) => http.get({ host: "127.0.0.1", port, headers: { host: "www.snu.gouv.fr" } }, (res) => ok(res.resume().statusCode)));
  isole.close();
  assert.equal(statut, 502);
});

test("configuration : relais exigés avant la bascule seulement, fuseau et boucle refusés", () => {
  assert.equal(lireConfig({}, MINUIT).bascule, MINUIT);
  assert.throws(() => lireConfig({}, MINUIT - 1), /RELAIS_WWW est obligatoire/);
  assert.throws(() => lireConfig({ BASCULE_A: "2027-01-01T00:00:00" }, 0), /BASCULE_A invalide/);
  assert.throws(() => lireConfig({ RELAIS_WWW: "https://admin.snu.gouv.fr" }, 0), /bouclerait/);
});

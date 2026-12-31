// Redirection des domaines snu.gouv.fr (SNU-164). Aucune dépendance.
// Avant la bascule, chaque domaine est relayé vers le site actuel (RELAIS_*) ;
// à partir de la bascule, toutes ses pages redirigent vers la destination.
const http = require("node:http");
const https = require("node:https");

const BASCULE_PAR_DEFAUT = "2027-01-01T00:00:00+01:00";

const DOMAINES = {
  "www.snu.gouv.fr": {
    destination: "https://api.api-engagement.beta.gouv.fr/r/campaign/81ab9bcb-0af7-4dc2-82b0-d809b1474af1",
    relais: "RELAIS_WWW",
  },
  "moncompte.snu.gouv.fr": {
    destination: "https://api.api-engagement.beta.gouv.fr/r/campaign/5eae0e97-7a3e-463c-bdf0-60b44dfd64d0",
    relais: "RELAIS_MONCOMPTE",
  },
  "admin.snu.gouv.fr": {
    destination: "https://www.jeveuxaider.gouv.fr/inscription/responsable",
    relais: "RELAIS_ADMIN",
  },
};

// Propres à une connexion : jamais transmis d'un côté à l'autre du relais.
const EN_TETES_DE_CONNEXION = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

const DELAI_RELAIS_MS = 30_000;

function lireConfig(env, maintenant = Date.now()) {
  const brut = env.BASCULE_A || BASCULE_PAR_DEFAUT;
  // Fuseau obligatoire : sans lui, l'heure serait lue dans celui du serveur (UTC).
  const bascule = /(Z|[+-]\d{2}:\d{2})$/.test(brut) ? Date.parse(brut) : NaN;
  if (Number.isNaN(bascule)) throw new Error(`BASCULE_A invalide : « ${brut} » (attendu : ${BASCULE_PAR_DEFAUT})`);

  const relais = {};
  for (const [domaine, { relais: variable }] of Object.entries(DOMAINES)) {
    if (env[variable]) {
      const url = new URL(env[variable]);
      if (url.hostname in DOMAINES) throw new Error(`${variable} pointe vers un domaine redirigé : le relais bouclerait`);
      relais[domaine] = url;
    } else if (maintenant < bascule) {
      // Le déploiement échoue plutôt que de couper un site avant l'heure.
      throw new Error(`${variable} est obligatoire avant la bascule (${brut})`);
    }
  }
  return { bascule, relais };
}

function trouverDomaine(req) {
  // X-Forwarded-Host : au cas où le pare-feu en amont réécrirait Host.
  for (const valeur of [req.headers.host, req.headers["x-forwarded-host"]]) {
    const hote = (valeur || "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    if (Object.hasOwn(DOMAINES, hote)) return hote;
  }
  return null;
}

function sansEnTetesDeConnexion(enTetes) {
  const exclus = new Set([...EN_TETES_DE_CONNEXION, ...(enTetes.connection || "").toLowerCase().split(",").map((nom) => nom.trim())]);
  return Object.fromEntries(Object.entries(enTetes).filter(([nom]) => !exclus.has(nom)));
}

function repondre(res, statut, enTetes, texte) {
  res.writeHead(statut, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...enTetes });
  res.end(texte);
}

function relayer(req, res, cible, domaine) {
  const amont = (cible.protocol === "https:" ? https : http).request(
    {
      hostname: cible.hostname,
      port: cible.port || undefined,
      method: req.method,
      path: req.url,
      headers: { ...sansEnTetesDeConnexion(req.headers), host: cible.host },
    },
    (reponse) => {
      const enTetes = sansEnTetesDeConnexion(reponse.headers);
      // Une redirection interne du site actuel ne doit pas exposer son adresse technique.
      if (enTetes.location && URL.canParse(enTetes.location, cible.origin)) {
        const url = new URL(enTetes.location, cible.origin);
        if (url.host === cible.host) enTetes.location = `https://${domaine}${url.pathname}${url.search}${url.hash}`;
      }
      // La vitrine est gardée 24 h par les navigateurs : elle masquerait la redirection après la bascule.
      if ((enTetes["content-type"] || "").startsWith("text/html")) enTetes["cache-control"] = "no-cache";
      res.writeHead(reponse.statusCode, enTetes);
      reponse.on("error", () => res.destroy());
      reponse.pipe(res);
    },
  );
  amont.setTimeout(DELAI_RELAIS_MS, () => amont.destroy(new Error("délai dépassé")));
  amont.on("error", (erreur) => {
    console.error(`Relais ${domaine} : ${erreur.message}`);
    if (res.headersSent) res.destroy();
    else repondre(res, 502, {}, "Site momentanément indisponible.\n");
  });
  res.on("close", () => amont.destroy());
  req.pipe(amont);
}

function creerServeur({ bascule, relais }, horloge = Date.now) {
  return http.createServer((req, res) => {
    const domaine = trouverDomaine(req);
    if (!domaine) {
      // Contrôle de santé, et adresse technique de l'application.
      if (req.url === "/sante") return repondre(res, 200, {}, horloge() < bascule ? "relais\n" : "redirection\n");
      return repondre(res, 404, {}, "Domaine inconnu.\n");
    }
    if (horloge() < bascule) return relayer(req, res, relais[domaine], domaine);

    const { destination } = DOMAINES[domaine];
    // 302 et non 301 : un navigateur garderait la 301 en mémoire, sans retour arrière possible.
    repondre(res, 302, { Location: destination, "Strict-Transport-Security": "max-age=31536000" }, `Redirection vers ${destination}\n`);
  });
}

module.exports = { DOMAINES, creerServeur, lireConfig };

if (require.main === module) {
  const config = lireConfig(process.env);
  creerServeur(config).listen(process.env.PORT || 8080, "0.0.0.0", () => {
    console.log(`Redirections prêtes, bascule le ${new Date(config.bascule).toISOString()}`);
  });
}

// Fermeture du SNU (SNU-164) : à partir du 1er janvier 2027, 00h00 (heure de Paris),
// toutes les pages de www.snu.gouv.fr renvoient vers la campagne API Engagement.
// Même bascule côté moncompte et admin : devops/build/front/nginx.conf.
if (Date.now() >= Date.parse("2027-01-01T00:00:00+01:00")) {
  window.location.replace("https://api.api-engagement.beta.gouv.fr/r/campaign/81ab9bcb-0af7-4dc2-82b0-d809b1474af1");
}

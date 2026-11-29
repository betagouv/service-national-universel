const { FeatureFlagModel } = require("../src/models");
const { FeatureFlagName } = require("snu-lib");

// Le flag s'active de lui-même à la fermeture des comptes de référents : le 15 décembre 2026 à
// 23h00 UTC, soit le 16 décembre à minuit, heure de Paris. `enabled` reste à false : c'est la
// fenêtre de dates qui le rend actif. Pour le couper ou l'avancer, modifier le document en base.
module.exports = {
  async up() {
    await FeatureFlagModel.create({
      name: FeatureFlagName.REFERENT_CLOSURE_CONTACT_MESSAGE,
      description:
        "À la connexion, invite les référents régionaux et départementaux dont le compte est désactivé à contacter la personne référente (fermeture de la plateforme fin 2026)",
      enabled: false,
      date: { from: new Date("2026-12-15T23:00:00.000Z"), to: new Date("2027-12-31T23:00:00.000Z") },
    });
  },

  async down() {
    await FeatureFlagModel.deleteOne({ name: FeatureFlagName.REFERENT_CLOSURE_CONTACT_MESSAGE });
  },
};

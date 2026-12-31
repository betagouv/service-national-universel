# Redirections des domaines snu.gouv.fr (SNU-164)

Petit serveur Node, sans dépendance, qui répond pour trois domaines :

| Domaine | Destination à partir de la bascule |
| --- | --- |
| `www.snu.gouv.fr` | campagne API Engagement `81ab9bcb-0af7-4dc2-82b0-d809b1474af1` |
| `moncompte.snu.gouv.fr` | campagne API Engagement `5eae0e97-7a3e-463c-bdf0-60b44dfd64d0` |
| `admin.snu.gouv.fr` | `https://www.jeveuxaider.gouv.fr/inscription/responsable` |

- **Avant la bascule** : il relaie chaque domaine vers le site actuel, qui reste utilisable.
- **À partir de la bascule** (1er janvier 2027, 00h00, heure de Paris) : toutes les pages redirigent (302), sans action manuelle. Le chemin et les paramètres ne sont pas transmis.

## Variables d'environnement

| Variable | Rôle |
| --- | --- |
| `RELAIS_WWW`, `RELAIS_MONCOMPTE`, `RELAIS_ADMIN` | Adresse technique du site actuel (`https://app-….cleverapps.io`). Obligatoires avant la bascule, inutiles après. |
| `BASCULE_A` | Facultatif. Autre date de bascule, fuseau compris : `2027-01-01T00:00:00+01:00`. |

## Mise en ligne sur Clever Cloud

1. Créer une application Node avec `APP_FOLDER=redirections` et les trois `RELAIS_*`, puis la déployer.
2. Vérifier `https://<adresse technique>/sante` : `relais` avant la bascule, `redirection` après.
3. Déplacer un domaine à la fois vers cette application, en vérifiant que le site répond encore.

Retour arrière : rattacher le domaine à son application d'origine.

Les sites actuels doivent rester allumés jusqu'à la bascule. Cette application, elle, doit rester en ligne tant que les DNS pointent ici.

## Tests

`npm test`

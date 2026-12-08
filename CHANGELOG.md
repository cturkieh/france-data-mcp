# Changelog

Toutes les modifications notables apparaissent ici. Format inspiré de
[Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) ; le projet suit
SemVer (la branche `0.x` autorise les breaking changes mineurs documentés).

## [Unreleased]

### Added

- **Une vigie hors de GitHub prévient quand un cron d'ingestion ne tourne plus.** Jusqu'ici toutes les
  alertes vivaient dans les jobs GitHub Actions eux-mêmes : un cron qui ne démarre jamais (quota épuisé,
  planification désactivée ou retardée par GitHub) ne prévenait personne. Chaque jour à 7 h UTC, un cron
  Vercel appelle `/api/vigie-ingestion`, qui lit `ingest_log` et vérifie que chaque source a réussi un run
  récemment (FINESS 30 jours, Ameli et CDS 14, RPPS, Sit@del et DVF 45, IRIS 400). Le verdict part au
  moniteur cron Sentry `ingestion-crons`. Chaque source en retard ouvre sa propre alerte, qui la nomme et
  donne le statut de la dernière tentative ; une base qui ne répond pas en 4 secondes compte comme un
  échec ; si la vigie elle-même cesse de tourner, Sentry signale le signal manquant. La page reste
  lisible par tous, mais seul l'appel du cron Vercel en production (en-tête
  `Authorization: Bearer $CRON_SECRET`) déclenche les alertes : boucler sur l'URL ne peut pas consommer
  le quota Sentry. Un secret absent ou un appel du cron refusé lève une alerte dédiée.
  Prérequis de déploiement : créer la variable `CRON_SECRET` dans Vercel (production) avant la mise en
  ligne, sinon le moniteur n'apparaît jamais (`/healthz` expose `cron_secret.configured`). La valeur ne doit
  porter ni espace ni retour à la ligne final, sinon Vercel refuse tout déploiement de production
  (`INVALID_CRON_SECRET`) : `openssl rand -hex 32 | tr -d '\n' | vercel env add CRON_SECRET production`.

### Security

- **Mise à jour de sécurité des dépendances, sans aucun saut de version majeure.** Côté
  production : `@sentry/node` 10.78 (retire `@fastify/otel` et les instrumentations
  OpenTelemetry vulnérables), `@supabase/supabase-js` 2.120, `@vercel/functions` 3.12 ; côté
  outillage, mineures et surcharges `pnpm.overrides` dans la même majeure. Effet mesuré :
  `pnpm audit --prod` passe de 26 à 1 vulnérabilité ; 36 des 76 alertes Dependabot devraient se
  fermer (projection d'après le lockfile). Aucune faille n'était exploitable : les modules visés
  étaient installés mais jamais chargés par l'endpoint ni par le paquet npm. Reste à traiter,
  car il faut une majeure : `vitest` (outillage de test), `@vercel/node` (outillage de build),
  `csv-parse` 5 → 7 (scripts d'ingestion seulement). Pour les utilisateurs npm : le plancher de
  `@supabase/supabase-js` passe à `^2.120.0`.
- **Vercel réinstalle les dépendances de zéro à chaque déploiement** (`installCommand` dans
  `vercel.json`). Cause : quand une dépendance disparaît du graphe (ici `ws`), pnpm supprime son
  dossier du cache de build mais laisse le lien `node_modules/.pnpm/node_modules/ws`, désormais
  cassé ; Vercel le suit en empaquetant `@vercel/functions` et le déploiement échoue en
  `ENOENT`. Sans ce réglage, la mise en production de cette mise à jour aurait échoué (la
  version en ligne serait restée l'ancienne). Coût : quelques secondes d'installation par
  déploiement.

### Changed

- **Les copies de secours `_previous` vivent 4 jours au lieu de 7 à 13, nettoyage quotidien.** Le
  disque Supabase est facturé à sa taille réservée : la copie RPPS (2 Go) encore présente au
  rechargement d'une autre source gonflait le pic pour rien. `cleanup-stale-previous.yml` tourne
  chaque jour. Le retour arrière manuel reste possible 4 jours après chaque rechargement.
- **Après un rechargement anormal, la copie de secours est gardée 4 jours avant tout nettoyage.**
  Rien n'est nettoyé tant qu'un run d'un workflow d'ingestion a démarré depuis moins de 4 jours sans
  finir en succès (en cours, tué, en échec), ni tant qu'un run de la source figure dans `ingest_log`
  depuis moins de 4 jours, `partial` et `failed` compris. Avant, un run tué juste après sa bascule
  perdait sa copie au nettoyage suivant. `--dry-run` (input `dry_run` du workflow) affiche la
  décision sans rien supprimer.

### Fixed

- **Le cron Sit@del télécharge à nouveau le fichier complet.** Depuis le 10/11/2026 l'export
  CSV du SDES coupait la connexion avant la fin : il manquait la dernière tranche, donc la fin
  du Val-d'Oise et tous les DOM. Le cron refusait ce fichier amputé et les permis de
  `dynamique_immobiliere` restaient au millésime chargé le 10/10. La requête demande
  désormais un tri explicite (`orderBy=CODE_INSEE`), avec lequel le fichier arrive entier.
  Mesures : `docs/experiences/2026-11-22-sitadel-export-tronque.md`.
- **`profil_iris` servira le nouveau millésime dès le prochain rechargement IRIS.** Les 5 RPC IRIS
  lisent la vue `iris_full`, et une vue suit ses tables par leur identifiant interne, pas par leur
  nom. Après le rechargement annuel (20 janvier), la vue serait restée sur les anciennes tables :
  ancien millésime servi, run en `success`, puis vue détruite au rechargement suivant et outil en
  erreur. Pas encore arrivé en prod, aucun rechargement IRIS n'ayant eu lieu depuis la création de
  la vue. `iris.ts` rattache désormais la vue aux tables en place avant la première bascule et
  après la dernière (`ingest_rebuild_iris_full()`, migration `20261122T230000`) ; un échec de ce
  rattachement finit en `failed` avec la commande de réparation. Défaut reproduit puis corrigé sur
  une base jetable : `docs/experiences/2026-11-22-iris-full-apres-bascule.md`.
- **Le nettoyage des copies de secours ne peut plus détruire une matview encore utilisée.**
  `ingest_drop_stale_previous` supprimait `<prod>_previous` en `CASCADE` : après un run arrêté
  entre la bascule et la reconstruction des matviews, celles-ci partaient avec la copie et les
  tools qui les lisent (recherche RPPS par nom, rayon, densité) seraient tombés en erreur. Sans
  `CASCADE`, le nettoyage échoue en 2BP01 sans rien supprimer et le workflow alerte, avec la
  commande de réparation. Migration `20261122T210000`. Défaut reproduit puis corrigé sur une
  base jetable : `docs/experiences/2026-11-22-nettoyage-sans-cascade.md`.

## [0.32.0] — 2026-11-07 — DVF sur une table nationale : Paris, Lyon et Marseille couverts, prix calculés sans échantillonnage

### Fixed

- **`cout_foncier` et `dynamique_immobiliere` couvrent toute la zone DVF, Paris, Lyon et
  Marseille compris.** Ces trois villes rendaient 0 vente : le cache par commune cherchait
  un fichier sous leur code ville, or seuls les arrondissements en ont. Ces fichiers sont
  en outre annoncés supprimés au 31/11/2026. `dvf_mutations` devient une table nationale,
  les 12 derniers mois publiés, chargée par `ingest-dvf.yml` : un cron mensuel détecte les
  livraisons semestrielles, et des contrôles calibrés sur les vraies données précèdent
  toute bascule. `data_freshness` expose la source `dvf`.
- **Prix DVF calculé sur toutes les lignes retenues du rayon, sans plafond.** Le calcul sur
  les 500 lignes les plus récentes aurait faussé le prix sur une table nationale (mesuré à
  10 km de Paris 15e, rayon maximal du tool : 9 206 €/m² au lieu de 8 261, soit +11 %).
  `n_ventes` n'est plus plafonné et peut dépasser 500. Mesures : `docs/experiences/2026-11-06-dvf-chargement-national.md`.

### Changed

- **`couverture.terrains` de `dynamique_immobiliere` vaut `indisponible:no_data` quand le
  rayon n'a aucune ligne DVF retenue** : zone non couverte (57, 67, 68, 976), ou aucune
  vente sur 12 mois. Il valait `ok` avec 0 terrain, soit un faux zéro. Tout client qui traite
  `indisponible:*` comme une panne doit distinguer ce cas (`cout_foncier` le faisait déjà).
- **Descriptions des tools DVF rendues exactes** : les « terrains » comptent toute mutation
  avec une surface de terrain, bâti compris, donc `prix_terrain_median` n'est pas le prix
  d'un terrain nu. Un rayon à cheval sur une zone non couverte rend `ok` avec les seules
  ventes de la partie couverte.

### Removed

- **Cache paresseux DVF** : téléchargement par commune à la demande et écriture en base
  depuis l'endpoint public. La table `dvf_commune_cache` et la RPC `dvf_in_radius` sont
  retirées par la migration `20261106T235900`, à appliquer après le déploiement.

## [0.31.2] — 2026-11-06 — `rpps_search_by_name` sans erreur sur les noms courts, fonctions internes réservées à `service_role`, FINESS adapté au flux ANS

### Security

- **Les fonctions internes d'ingestion et de géocodage sont réservées à
  `service_role`.** Supabase donne par défaut le droit d'exécution à `anon` et
  `authenticated` sur toute nouvelle fonction de `public`, et `REVOKE ... FROM
  PUBLIC` ne le retire pas. 33 fonctions restaient ainsi appelables avec la clé
  publique, sans usage par `src/` ou `api/`. Aucun appel vu dans les logs
  disponibles (24 h). Droit retiré en prod le 2026-11-06. Un test fait désormais
  échouer la CI si une fonction `ingest_*` ne retire pas ce droit.

### Added

- **Agent Skill public `skills/france-data-mcp/SKILL.md`.** Un skill au format
  Agent Skills apprend à n'importe quel agent (Claude Code, Cursor, Codex…)
  quand et comment appeler le serveur : carte des 37 tools avec l'argument clé
  et le piège de chacun, cinq workflows (offre de soins autour d'une adresse,
  établissement par son nom, profil d'une commune, étude d'implantation,
  fermeture ou reprise d'un site), règles de citation (`data_age_days`,
  `perimetre`, mentions de source) et limites. Installation :
  `npx skills add cturkieh/france-data-mcp --skill france-data-mcp`, documentée
  dans les deux README. Distinct des skills contributeurs de `.claude/skills/`.

### Fixed

- **`rpps_search_by_name` ne tombe plus en HTTP 500 sur les noms courts.** Le
  trigramme parcourait les 2,3 M de lignes de `rpps` : un nom court dépassait la
  coupure à 10 s dès que les données n'étaient pas en mémoire, et le plafond de
  2 000 candidats, appliqué avant le tri, perdait des personnes (3 sur 6 portant
  le même nom rare). Le trigramme cherche désormais dans 2 petites listes de noms
  et de prénoms distincts, reconstruites à chaque ingestion RPPS. Sur 2 224
  recherches testées sur une copie locale : aucune au-delà de 10 s estimées,
  contre 198 à 397 avant, et les mêmes lignes qu'une recherche sans plafond. Un
  57014 restant remonte comme une panne visible dans Sentry : il n'accuse plus
  l'appelant d'un « nom très commun » et n'écrit plus le nom cherché dans les
  logs. Mesures : `docs/experiences/2026-11-06-rpps-noms-distincts.md`.

- **Liens Smithery retirés.** La page du serveur et son badge répondent 404 : le
  badge des README et le bouton de la page d'accueil sont supprimés.

- **Ingestion FINESS : le changement de format du flux ANS du 15 octobre ne
  bloque plus le swap.** L'ANS publie désormais toujours le Lambert 93 dans
  `coordonneeX/Y` et le WGS84 dans `direction*`, et 53 570 adresses ne portent
  plus que la paire Lambert. Le cron du 2026-10-15 a refusé le swap (24,73 %
  de coordonnées « inexploitables » pour un plafond de 5 %). Le parseur
  reprojette maintenant une paire Lambert 93 seule en WGS84 (`proj4`, en
  devDependency des scripts, jamais dans la lib), disposition `lambert_only`,
  provenance toujours `ans`. Une paire seule hors emprise Lambert 93 (DOM,
  2 266 adresses) reste inexploitable et comptée. Banc sur les 184 973
  adresses du flux à deux paires : écart entre reprojection et WGS84 ANS
  médian 4 mm, maximum 7 mm. Dry-run contre la prod : 24 450 points
  reprojetés, couverture géo 99,04 %, validation passée.

## [0.31.1] — 2026-10-05 — Six issues Sentry fermées : fautes caller et limites amont reclassées (-32602 / -32000), timeouts DVF et RPPS corrigés (index `geog` GiST + budget 15 s), contexte d'erreur RPPS

### Fixed

- **`cout_foncier` / `dynamique_immobiliere` : la recherche DVF par rayon
  n'est plus coupée en timeout** (Sentry `FRANCE-DATA-MCP-T`, 11 events en un
  jour). La RPC `dvf_in_radius` filtrait `geom::geography` : le cast rendait
  l'index GiST inutilisable, d'où un scan complet de la table sous le budget
  de 3 s du rôle `anon`. Migration : colonne `geog` STORED + GiST dédié, RPC
  sur `geog` avec `statement_timeout` 15 s, sortie explicite sans colonnes
  géométriques hex hors contrat.
- **`professionnels_rpps_par_dept` : `rpps_par_specialite_dept` retrouve son
  `statement_timeout` de 15 s et son `search_path`** (Sentry
  `FRANCE-DATA-MCP-Q`), perdus lors de deux re-créations successives de la
  fonction ; elle était coupée au plafond de 3 s du rôle `anon`. Garde-fou
  `lookup-statement-timeout.test.ts` étendu aux deux RPC.
- **`professionnels_rpps_in_radius` / `professionnels_rpps_par_dept` : un
  échec attache à Sentry un contexte anonymisé** (rayon ou département,
  présence des filtres, pagination, jamais de coordonnées) pour diagnostiquer
  les timeouts (Sentry `FRANCE-DATA-MCP-8`).
- **`entreprises_in_radius` : un `departement` invalide est une faute de
  l'appelant, plus une panne serveur** (Sentry `FRANCE-DATA-MCP-R`). Un
  scanner de sécurité passait un chemin de fichier en `departement` : DINUM
  renvoyait HTTP 400, capturé en `internal_error`. `searchEntreprises`
  pré-valide le code (`isExistingDept` : 01-95 sauf 20, `2A`/`2B`, DOM/COM),
  le code postal (5 chiffres) et `q` (3 caractères minimum sans autre filtre,
  règle DINUM) avant tout appel réseau et convertit en `RangeError` (-32602) un HTTP 400
  DINUM dont le motif cite un paramètre fourni par l'appelant (`q`,
  `departement`, `code_postal`, `code_commune`, `activite_principale`), y
  compris quand le corps est tronqué à 500 caractères ; un 400 sur un
  paramètre construit côté serveur reste une `HttpError` capturée (une dérive
  de nos URL ne doit jamais passer pour une faute client). Le motif est
  reconnu cité entre backticks ou sans (« paramètre code_postal »). Un siège
  à Monaco ou hors France ne fait plus échouer l'enrichissement de
  `entreprise_by_siren` : il est marqué `not_attempted`.
- **`geocode_adresse` : une adresse que l'IGN refuse est une faute de
  l'appelant** (Sentry `FRANCE-DATA-MCP-P`). `geocodeMany` applique la règle
  IGN du paramètre `q` avant réseau (3 à 200 caractères, commence par une
  lettre ou un chiffre) et convertit en `RangeError` (-32602) un HTTP 400 dont
  le `detail` IGN porte sur `q`, `postcode` ou `citycode` (paramètres de
  l'appelant) ; un 400 sur `limit`/`type` reste une `HttpError` capturée.
- **Limite de débit amont (HTTP 429 après retries) : plus capturée comme un
  bug** (Sentry `FRANCE-DATA-MCP-S`, `etablissement_by_siret` sur INSEE). Le
  handler répond JSON-RPC `-32000` avec `retryAfterSeconds` et `upstreamHost`
  dans `error.data`, logue `outcome=upstream_rate_limited` (status 503,
  niveau warn) et remonte à Sentry en `warning` agrégé par host (fingerprint
  `mcp_upstream_rate_limited` + host) au lieu d'une `error` par event : le
  volume reste visible sans noyer les vraies pannes. `RateLimitExceededError`
  expose `retryAfterSeconds`.

## [0.31.0] — 2026-09-22 — `etablissement_finess_by_nom` (un établissement de santé par son nom, commune prouvée), permis Sit@del lus en base avec l'année en cours servie à part, fix « 0 logement » Paris/Lyon/Marseille

### Added

- **`etablissement_finess_by_nom` — un établissement de santé par son NOM**
  (plan `docs/plans/finess-recherche-par-nom.md`). « Le nouveau quartier
  derrière l'IGR » : geo-intel envoyait le nom à la BAN, qui ne connaît que
  des rues (« rue Gustave » n'importe où). FINESS se cherchait par numéro,
  catégorie ou rayon, jamais par nom. Le LLM extrait le nom (et la commune
  s'il la connaît), le tool vérifie contre le référentiel et rend les fiches
  avec le point exact. Migration `20260922T100000` : fonction
  `finess_nom_normalise` (IMMUTABLE, jumelle de `normalizeForCompare` — 5,8 %
  des raisons sociales portent des accents), index GIN trigramme recopié dans
  `ingest_create_finess_staging` (parité prouvée par `staging-parity`), RPC
  `finess_search_by_name` (`word_similarity`, `<%` indexé, seuil de rappel
  0,5 ; le nom cherché est normalisé PAR LA RPC avec la même fonction que la
  colonne — une seule normalisation fait foi, le TS ne fait que valider ;
  territoire = plage INSEE `BETWEEN` portée AVANT le `LIMIT`, `communeInseeRange`
  source unique PLM : 75056 → 75101-75120, un post-filtre TS perdait du rappel
  sur Lyon/Marseille — revue). Lib : `searchFinessByName` +
  `resolveFinessNameCandidates` (pure) ; seuil de DÉCISION 0,8 **mesuré** sur
  25 noms (vrais matchs à 1,00, faux positifs ≤ 0,79 : « GEORGES POMPIER »,
  « CH DE VERNON ») ; rang de famille à similarité égale
  (`FINESS_FAMILLE_PRIORITE_NOM`, à côté de la taxonomie : hôpital avant sa
  pharmacie, son CMP, son EFS — « Necker » : 5 fiches à 1,00 dans le 15e),
  puis fiche AVEC point avant fiche sans (2,4 % n'en ont pas) ;
  `commune_prouvee` au niveau commune-mère seulement quand TOUS les candidats
  retenus y sont — jamais un premier servi seul (« Clinique Pasteur » : 16
  fiches, 9 villes → `communes_divergentes`) et **jamais sur un ensemble
  tronqué** (`tronque: true` quand la RPC rend `limit` lignes ET que la
  dernière est encore ≥ 0,8 — le rappel à 0,5 remplit souvent la fenêtre de
  bruit, mesuré 13/25 faux « tronqué » avant cette règle ; « Sainte Marie » :
  77 communes, 39 dans le top 50 — revue). `statut` unique | ambigu | aucun (l'IGR est `ambigu` par
  nature : 4 fiches), `lignes_rejetees` visible, `meilleure_similarite: null`
  = aucune ligne dans le territoire demandé (hint faux) ≠ nom inconnu ;
  `code_insee` XOR `departement` et `limit` entier 1-200 validés dans la lib
  (publiée npm). Table d'abréviations **écartée sur mesure** : « CH de
  Bretagne Sud » n'existe pas sous ce nom, « ch » court ajoute du bruit ;
  limite documentée dans la description. Preuves : 31 tests lib (strings
  PostgREST, similarité illisible → comptée, aucune lisible → throw,
  troncature, plage PLM, invariants), 4 tests boundary,
  `scripts/finess-name-parity.ts` (25 cas attendus, point non nul exigé sur
  le premier, exit 2 sur erreur). 36 → 37 outils.

### Changed

- **Permis de construire Sit@del lus EN BASE, plus en direct sur l'API DiDo**
  (mesuré 2026-09-21 : l'appel live prenait 35–37 s par commune même filtré,
  soit ~42 des ~45 s de `dynamique_immobiliere`, et DiDo répond `429` dès deux
  appels concurrents). Nouvelle source d'ingestion `sitadel` : cron mensuel
  (`ingest-sitadel.yml`, le 10), fichier filtré côté serveur DiDo (« Tous
  Logements », année courante − 5 : 107 Mo / 97 s au lieu de 1,3 Go), agrégé
  commune × année dans `sitadel_logements` (209 725 lignes, 34 969 communes).
  Même pattern que les cinq autres sources : SHA256, gardes avant swap, swap
  atomique, canary (3 communes réelles), `ingest_log`, alerte échec/run tué,
  vigie « donnée malade » avec fermeture automatique, `data_freshness`
  (âge max attendu 45 j), nettoyage des `_previous`. Contrat `PermitsResult`
  inchangé à ce stade (modifié par la puce suivante) ; pas de repli live
  (commune absente → `indisponible:no_data`). Fenêtre d'années **ancrée sur le
  dernier mois publié, pas sur l'horloge** (sinon −17 % de lignes chaque
  10 janvier et 10 février → swap refusé deux crons par an, trouvé en revue).
  Gardes calibrées sur mesure : filtre serveur inopérant, lignes illisibles,
  **mois en double** (seul témoin d'une série republiée en double — toutes les
  autres bandes resteraient vertes), communes, total national, années pleines
  sans leurs 12 mois, volume ; « source tarie » (dernier mois publié > 4 mois)
  → run `partial` avec swap, pas `failed` (une issue idempotente, pas un email
  par mois). Le canary prouve aussi que la **lecture `anon` a survécu au swap**
  (`anon_read_perdue`) : il tourne sous `service_role`, aveugle à une policy
  perdue, et une table sans policy rend `[]` sans erreur. `staging-parity`
  garde colonnes/CHECK/PK/index/policy contre la dernière staging-create.
  `IngestLogEntry.source` typé `IngestSource`, `IngestStderrPrefix` dérivé.
  Preuves : 2 ingestions réelles (209 725 lignes, 2e swap et rotation
  `_previous` compris), parité table ↔ live 12/12 (`scripts/sitadel-parity.ts`,
  ~150 ms vs ~35 s), `dynamique_immobiliere` Villejuif ~45 s → 10,9 s.
  Détail : `docs/plans/sitadel-ingestion.md`.
- **`dynamique_immobiliere` : l'année en cours, incomplète, n'est plus sommée
  aux années pleines** (décision produit 2026-09-22). Le SDES publie avec
  ~2 mois de retard : en septembre, 2026 n'a que 7 mois et, servie comme 2025,
  se lisait en chute de 80 % (Villejuif : 68 contre 328). `permitsForCommune`
  lit `mois_couverts`, sort la dernière année publiée dans `annee_en_cours`
  quand elle a moins de 12 mois (seule la plus récente peut l'être) et ne somme
  que `years` années PLEINES (`limit years + 1`). `PermitsResult` devient une
  **union discriminée** `PermitsFenetre | PermitsNoData` : `no_data` ne porte
  AUCUN total, le composite ne peut plus lire de zéros (le bug « 0 servi comme
  fiable » avait frappé deux fois avec des zéros typés). Contrat MCP :
  `note.logements_*_recent` et `info.habitants_attendus` = années pleines ;
  nouveau `info.permis { annees_pleines, annee_en_cours: { annee,
  mois_couverts, logements_autorises, logements_commences } | null }` ; trois
  statuts `partiel:` de plus sur `couverture.permis`, tous SERVIS mais non
  scorés — `fenetre_courte` (moins de 5 années en base ; mesuré : 1 commune
  vivante, 27676, trou complet en 2022), `annees_incompletes` (une année de la
  fenêtre a moins de 12 mois publiés — les communes nouvelles naissent au
  1er janvier, une année amputée n'est jamais légitime ; mesuré 0 aujourd'hui,
  `par_annee[a].mois_couverts` exposé), `lignes_illisibles` (une ligne rejetée
  au parse a amputé la fenêtre). Une commune dont seule l'année en cours existe
  reste `no_data` (elle est servie dans `annee_en_cours`). **Impact mesuré en
  prod** : la fenêtre passe de « 4 pleines + 7 mois » à 5 pleines, soit
  +14,1 % sur les logements autorisés France (1 787 915 → 2 039 983) ; sur
  l'axe permis de `computeSignal`, 1 670 communes (4,8 %) changent de classe
  (1 399 en hausse, 271 en baisse). Seuils 100/30 **conservés** : ils
  supposaient nominalement « 5 ans », c'est la fenêtre qui se met en
  conformité. `years` ≤ 5 (`SITADEL_DEFAULT_YEARS`, test garde-fou contre la
  rétention du cron) ; `years`/`currentYear` validés (`RangeError`) ; warn
  « série tarie » si l'année en cours a plus d'un an de retard ;
  `MOIS_PAR_AN` exporté, partagé avec le garde du cron. Preuves : tests rouges
  sans le fix, parité guichet 12/12 + replis 3/3 (`scripts/sitadel-parity.ts`
  prouve désormais le SPLIT et la complétude : mois distincts du CSV DiDo vs
  `mois_couverts` par année, exit 2 sur preuve nulle ≠ exit 1 sur écart).
  **À signaler à geo-intel** : `couverture.permis`, `info.permis`, et le
  décalage de classes.

### Fixed

- **`dynamique_immobiliere` : « 0 logement autorisé » servi comme une donnée
  fiable à Paris, Lyon, Marseille — et pour toute commune absente de Sit@del.**
  Deux causes empilées. (1) Le composite ignorait le verdict de la brique :
  `runSection` pose `ok` dès l'absence de throw, or `permitsForCommune` rend
  `indisponible:no_data` SANS throw → `couverture.permis: "ok"` + zéros.
  `permisStatus` (jumeau de `flagTruncation`) fait désormais primer ce verdict.
  (2) Le géocodage inverse rend un code arrondissement (75115, 69383, 13208) que
  Sit@del ne connaît pas (commune entière seulement) : la brique replie via
  `parentCommuneInsee`, et le chiffre de la VILLE ENTIÈRE est exposé
  (`meta.code_commune_permis`), étiqueté `partiel:ville_entiere_plm` et jamais
  scoré (Paris entier rendrait `signal: "fort"` partout). La fixture de test
  simulait Paris en `75056`, ce qui masquait le bug ; tests rouges sans le fix.
- **`permitsForCommune` : corruption ≠ absence.** Des lignes en base dont aucune
  n'est lisible → throw (plus `no_data`) ; `null` n'est plus lu comme 0.

- **Vigie « run vert mais donnée malade » : fermeture automatique des issues
  `ingest-anomaly`** (post-mortem 2026-09-07 : les issues #82 Ameli et #83 CDS
  « source tarie » — publication CNAM gelée depuis le 2026-08-17, vérifié sur
  data.gouv — n'avaient AUCUN chemin de fermeture, seul le drain BAN fermait
  les siennes ; le corps de l'issue disait « se ferme à la main »). Le script
  `notify-ingest-anomaly` distingue désormais une décision **prouvée saine**
  (`healthy: true` : une ligne lue, âge dans la cadence, pas de `partial`) de
  l'absence de preuve (aucune ligne, lecture impossible → `healthy: false`,
  jamais de fermeture sur une vigie aveugle) et expose `should_close` +
  `close_labels` + `close_comment` ; la composite ferme via l'émetteur unique
  `upsert-ops-issue` (action `close`) avec la clé `ingest-anomaly,<source>`
  SANS type — un run sain résout `stale`, `partial` et l'escalade
  `partial+stale` d'un coup (sous-ensemble strict des labels d'ouverture,
  testé). `should_close` et `should_notify` sont exclusifs par construction
  (union discriminée à littéraux, pas de `boolean`). **« Sain » est une preuve
  positive** (revue altitude, test rouge d'abord) : un court-circuit
  `same_checksum` écrit `success` sans re-tester swap, matview ni canary, donc
  un skip après un run `partial`, ou une tête `failed`, n'est PAS sain et ne
  ferme rien — sinon la vigie aurait refermé son propre signal `partial` au
  premier skip avec un « ✅ résolu » mensonger. Contrôle aval du step de
  fermeture (`id: close` + `::warning::` si `outcome` ∉ closed|absent), même
  garde que le drain BAN (run #33960886473). Deux trous fermés par la revue
  silent-failure (tests rouges d'abord) : un run **forcé** (`FORCE_REINGEST`)
  sur un fichier amont identique compte comme ingestion réelle (règle
  `data_freshness` intacte) mais n'est PAS sain (sha comparé à l'ingestion
  réelle précédente — le forçage FINESS post-merge du 2026-09-06 aurait fermé
  une issue « source tarie ») ; une ligne de tête venue d'un **autre run**
  (audit de ce run perdu) alerte encore mais ne ferme jamais. Un run « sans
  anomalie mais non prouvé sain » sort en `::warning::` (état qui peut durer
  des mois sur une source gelée).
  Aucun changement de wording des alertes ; le corps de l'issue annonce la
  fermeture automatique. Preuve attendue : les issues #82/#83 se fermeront
  seules au premier cron Ameli/CDS servant un fichier CNAM renouvelé.

## [0.30.0] — 2026-09-06 — FINESS phase 2 clôturée : colonnes dédiées + `geo_precision` par résultat + SIRET ANS dans le resolver, drain BAN factorisé avec fermeture automatique des issues, lookups FINESS ×3 000 plus rapides

> Surface MCP : 13 référentiels / 36 outils ; `FinessResult` gagne `geo_precision` et `siret_ans` ; l'étiquette `lambert93_natif_finess` devient `point_etablissement_finess` (contrat de métadonnées, d'où la version mineure). Trois migrations appliquées en prod (`20260906T160000`, `T170000`, `T180000`). **Run FINESS forcé post-merge (run #34037843003, 2 min) : success, 0 point déplacé, provenances identiques (78 243 / 21 222 / 2 720 / 2 549 sans point), `raw` vide sur 104 734 lignes, couverture 97,57 %, aucun warning.** Preuves MCP prod : `etablissement_by_finess` sert `geo_precision: "adresse"` + `siret_ans`, un établissement sans point n'a pas de `geo_precision`, `verifier_site_actif` sur un EGE sans SIRET RPPS ressort `method: finess_ans` avec un SIRET actif confirmé DINUM. PR #80 et #81, revues `/review-fix` complètes.

### Changed

- **FINESS : colonnes dédiées `siret`, `cle_ban`, `score_ban`, `geom_source` et
  précision par résultat** (backlog FINESS phase 2, items 2 et 10 — plan
  `docs/plans/finess-phase-2-cloture.md`, migration `20260906T160000`
  appliquée en prod le 2026-09-06). La provenance du point sort de `raw`
  (jsonb, illisible des tools) pour une colonne sous **deux contraintes** :
  vocabulaire fermé (`ans` | `previous_ingest` | `ban_address`, parité avec
  `GEOM_SOURCES` TS ET avec le `CHECK` testée) et `geom ⇔ geom_source` (un
  point a toujours une provenance, une ligne sans point n'en a jamais — l'ancienne
  RPC Lambert 93 `ingest_apply_finess_geom_batch`, morte depuis l'ANS et
  capable de poser un point sans provenance, est supprimée). Peuplement
  one-shot depuis `raw`, vérifié à l'apply : 104 734 lignes, 2 549 sans point
  = 2 549 sans provenance, 78 243 `ans` / 21 222 `previous_ingest` / 2 720
  `ban_address`, 91 542 SIRET, 0 hors vocabulaire. Staging recréée en superset
  strict ; **trou comblé** : `staging-parity.test.ts` gagne un bloc `finess`
  (la table n'avait aucun garde de parité d'index). `cle_ban` et `score_ban`
  n'ont pas encore de lecteur côté tools (décision assumée : matière d'audit
  SQL — clé sans `_` = centroïde communal refusé, distribution des scores — et
  future jointure BAN, sortie de `raw` en même temps que le reste pour ne pas
  recréer la staging deux fois).
  Repli, pose BAN et diff écrivent/lisent la colonne ; RPC de lecture
  recréées avec `siret` + `geom_source` (et le `statement_timeout = '15s'` de
  `20260528T130000`, qu'un `DROP FUNCTION` aurait perdu — attrapé par
  `lookup-statement-timeout.test.ts`). `raw` reste dans le schéma, vide.
  **Revue du même jour, seconde migration `20260906T170000`** : les RPC de
  lecture comparaient `CHAR(n)` à un paramètre `TEXT` (post-mortem V0.10.1
  recopié tel quel depuis 2026-05) → PK et index inutilisables ; cast côté
  paramètre, mesuré prod : `finess_by_num_finess` **369-623 ms → 0,11 ms**,
  `finess_by_categorie` 29,5 → 2,0 ms. Et `finess_siret_idx`, posé sans
  consommateur (2 688 kB, 0 scan), retiré des deux côtés. Troisième migration
  `20260906T180000` : le `CASE` de propagation du repli perd son `ELSE` (une
  provenance inconnue → NULL → contrainte violée → cron en échec LOUD, jamais
  dégradée en `previous_ingest`), et la vérification du peuplement one-shot
  devient un bloc `DO` rejouable sur toute base (échec si `raw` bien formé
  absent des colonnes).
  Côté lib, `FinessResult` gagne **`geo_precision`** (posé seulement avec
  `coords`, toujours `adresse` : point ANS natif, point BAN accepté par
  précision ou hérité — warn 1-shot de drift si un point arrive sans
  provenance) et **`siret_ans`** (fait brut, jamais interprété) — pas de
  `precis_count` FINESS au panorama : il vaudrait `count` par construction.
  **Décision (item 10 clos)** : pas
  de centroïde communal pour les 647 sans voie — un centroïde dans `finess.geom`
  serait recopié par le cron RPPS en `finess_join`, tier précis du GiST partiel ;
  ils restent servis par catégorie et par numéro avec `coords: null`, invisibles
  des recherches par rayon. `vitest.config.ts` exclut `.claude/worktrees/**`
  (un worktree d'agent faisait tourner une seconde copie de chaque test).
- **Étiquette de métadonnées `lambert93_natif_finess` → `point_etablissement_finess`**
  (changement de contrat, d'où la V0.30.0) : l'ancienne décrivait le Lambert 93
  du CSV DREES, mort le 2026-07-20 ; la note dit désormais la vérité (WGS84
  ANS ou BAN, `geo_precision` par établissement, `siret_ans` non vérifié).
  Descriptions des trois tools FINESS portées par UNE note partagée
  (`FINESS_SOURCE_ANS_NOTE`) ; l'ancienne note « le dump DREES abrège à ~38
  caractères » retirée (obsolète : 82 caractères max servis, 24 313
  établissements au-delà de 38) ; message `not_found` de
  `etablissement_by_finess` réécrit (« en service », plus « base DREES »).
  Nouveau helper `core/warn-once.ts` : le warn 1-shot vivait en quatre copies
  (Ameli, raffinage ×2, FINESS), chacune avec son reset à ne pas oublier.
- **Resolver SIRET : le SIRET déclaré par l'ANS amorce la cascade** au même rang
  que les SIRET RPPS (source `finess_ans`, dédoublonné). DINUM confronte chaque
  candidat, « actif prime » et le repli géo L1 traitent un SIRET ANS périmé
  exactement comme un SIRET RPPS périmé (testé : actif → `best_match`, fermé
  → `best_match_ferme` + repli). `method` gagne `finess_ans` (cascade nominale
  amorcée par l'ANS seul, sans déclaration RPPS) ; `no_rpps` couvre désormais
  « ni RPPS ni ANS ». Mesure prod du 2026-09-06 : sur 3 000 EGE à SIRET ANS,
  59 % n'ont AUCUN SIRET côté RPPS (là où la cascade n'avait que le repli
  géographique) ; les 1 241 qui en ont un concordent à 100 % (même producteur
  ANS — ce n'est pas une preuve d'actualité, la confrontation SIRENE l'est).
  **Risque accepté, écrit ici** : quand le SIRET ANS est actif et matche
  l'adresse, la cascade s'arrête comme avec un SIRET RPPS actif — le repli géo
  et son arbitrage « actif prime » ne sont pas appelés ; un site repris dont la
  déclaration ANS serait périmée MAIS encore active côté SIRENE sortirait
  `actif` sur l'ancien SIRET (même comportement qu'un SIRET RPPS périmé et
  actif). La mesure §2.5 du plan (300 EGE sans SIRET RPPS, DINUM live) est
  reportée ici : **299 EGE mesurés, SIRET ANS actif côté DINUM 159 (53 %),
  fermé 9 (3 %, sous le seuil de renoncement de 10 %), inconnu de DINUM 131
  (sans clé INSEE : SIREN multi-sites tronqués) ; 66 établissements passent de
  « aucun match » à un SIRET actif, `method = finess_ans` sur 142.** La mesure
  a aussi révélé une régression corrigée avant release : la graine ANS
  explorait un SIREN, DINUM échouait ou tronquait, et la garde « DINUM en
  erreur → pas de repli » (conçue pour la cascade RPPS) supprimait le repli
  géographique que l'établissement avait sans SIRET RPPS — **22 matchs actifs
  perdus**. Désormais seule une erreur DINUM sur un SIREN déclaré par RPPS
  bloque le repli (garde exacte, revue) ; un amorçage ANS seul, ou une erreur
  sur le seul SIREN ANS, garde son repli, sous la raison dédiée
  `no_best_match_with_dinum_errors`. **Re-mesuré après correctif (même
  échantillon, DINUM live plus dégradé ce passage : 173 SIREN inconnus contre
  131) : 0 match actif perdu, 42 gagnés, 247 résolutions identiques.** Les
  absolus varient avec la disponibilité DINUM d'un passage à l'autre ; la
  classe de régression, elle, est à zéro. `method = finess_ans` n'est posé que
  sur une cascade nominale sans repli tenté.
  Parseur : SIRET ANS hors 14 chiffres → colonne `null` + compteur
  `siretMalformed` avec l'exemple rejeté (info sous 1 %, warning au-delà,
  jamais fatal ; 0 mesuré), **plancher relatif de remplissage `MIN_SIRET_FILL`
  0,80** (baseline 87,4 %) — un champ renommé côté ANS ne videra plus la
  colonne en `success` —, et `scoreBanUnparsable` (même politique).
- **Les warnings de validation FINESS atteignent enfin quelqu'un** (revue
  silent-failure 2026-09-06) : ils étaient `console.warn` seuls, invisibles de
  la vigie post-cron (qui lit `ingest_log.status`) et effacés avec le log
  Actions à 90 jours. Désormais persistés dans `ingest_log.error_message` et
  le run passe `partial` (swap maintenu, issue idempotente + email à
  l'ouverture). Corollaire : un débordement de colonne anecdotique (1
  téléphone) devient une info ; warning au-delà de 0,1 % (`OVERFLOW_WARN_RATE`),
  fatal au-delà de 1 %, inchangé. `ingest_finess_staging_diff` sans
  `staging_geom_source` → throw (plus de `{}` muet). Côté lib, un point servi
  avec `geom_source` `null` ou hors vocabulaire → throw (états impossibles par
  la contrainte, jumeau `rpps-db`) ; une RPC sans la colonne (fenêtre de
  déploiement) → warn 1-shot ET note dans `query_metadata`. Le type
  `FinessStagingRow` porte `geom ⇔ geom_source` (union discriminée, comme
  `ResolvedCoordinates`), `FinessResult.geo_precision` est typé `"adresse"`,
  et l'amorçage du resolver est un objet `SeedSirets { rpps, all }` impossible
  à permuter (le SIRET ANS ne départage jamais deux candidats).
- **Drain BAN : un `workflow_call` + trois appelants, et les issues
  `pending-geocode` se ferment toutes seules** (backlog FINESS phase 2, item 9 ;
  plan `docs/plans/finess-phase-2-cloture.md` §3). Les trois fichiers
  `ban-backfill-{rpps,ameli,finess}.yml` (121-132 lignes chacun, **six** valeurs
  divergentes + un bloc d'exit code 2 propre à FINESS) deviennent un corps
  UNIQUE `.github/workflows/ban-backfill.yml` (`on: workflow_call`, inputs
  `source`, `source-label`, `issue-labels`, `failure-modes`, `killed-hint`,
  `max`) et trois appelants de ~55 lignes qui ne
  portent plus que le déclencheur (`workflow_run` + `workflow_dispatch`), la
  concurrence, la garde `conclusion == 'success'`, `permissions` (GitHub les
  calcule chez l'appelant) et `secrets: inherit`. Un `workflow_call` et pas une
  composite : une composite ne peut lire NI `job.*` NI `secrets.*` (prouvé prod,
  run #33960886473) — le corps porte justement l'alerte `job-status`. Toute
  correction du drain (le `cancelled()` de septembre) ne se recopie plus 3 fois.
- **Fermeture automatique des issues `pending-geocode`** — `notify-pending-geocode`
  ouvrait une issue de surveillance après chaque cron et **rien** ne la fermait :
  #56 (Ameli) et #63 (RPPS) ont dû l'être à la main le 2026-09-06. Le drain qui
  vide la file EST le signal : le step « Close pending-geocode issue » appelle
  `upsert-ops-issue` (nouvel input `action: open | close` — l'émetteur d'issues
  reste UNIQUE, invariant vérifié par `workflows-alerting.test.ts`) sous trois
  gardes — `success()`, `inputs.max == ''` (un canari ne prétend jamais avoir
  vidé la file) et `steps.drain.outputs.still_pending == '0'`.
  `still_pending` (= `rejected + unresolved + contractBreached + remaining`)
  mesure la **même grandeur** que la RPC qui a OUVERT l'issue
  (`<source>_measure_ban_to_geocode` : clés ni acceptées ni plafonnées à
  `BAN_MAX_ATTEMPTS`) : fermer sur `remaining` — qui ne compte que la
  troncature `--max` — aurait laissé un drain **qui rejette tout** clore la
  vigie sur un « ✅ file vidée » mensonger (revue). Tout compteur absent vaut
  `unknown`, jamais `0` : le défaut est fail-CLOSED. `scripts/ban-backfill.mjs`
  publie `processed` / `accepted` / `remaining` / `still_pending` /
  `finished_at` en `$GITHUB_OUTPUT` (heredoc à délimiteur aléatoire, patron
  `shared.ts`). Best-effort de bout en bout (`continue-on-error` +
  `core.warning`/`core.error`) **doublé d'un step de contrôle** : une fermeture
  non confirmée — API en panne, mais surtout composite non chargée, la panne du
  run #33960886473 — sort en `::warning::` au lieu d'être avalée par le
  `continue-on-error`. La logique GitHub API vit dans
  `.github/actions/upsert-ops-issue/close-ops-issue.cjs` — TESTÉE
  (`close-ops-issue.test.ts`, 12 cas : labels vides **ou blancs** = refus net
  — un filtre vide fermerait tout le dépôt —, PR écartées, commentaire avant
  fermeture, page pleine, API en panne) et chargée par `require` comme le fait
  le runner, plutôt qu'un bloc inline vérifiable seulement par grep.
- **`notify-pending-geocode` : deux registres d'issue, deux jeux de labels.**
  Le registre DÉGRADÉ (« ⚠️ mesure des adresses à géocoder indisponible », la
  seule alerte actionnable du canal) portait les mêmes labels que le registre
  informatif : le drain l'aurait fermé alors qu'un drain réussi ne dit **rien**
  de l'état de la RPC de mesure (revue). Son label primaire devient
  `pending-geocode-measure` (`MEASURE_UNAVAILABLE_LABEL`) — pas un label en
  plus : le filtre `labels` de l'API GitHub est un ET, un sur-ensemble aurait
  continué de matcher. Les labels viennent désormais de la décision TS (output
  `issue_labels`), plus du YAML.
- **`scripts/ban-backfill.mjs` : `--max` invalide = throw.** `--max abc`,
  `--max 0`, `--max -5` retombaient sur `undefined` = **drainage complet**
  silencieux, alors que le workflow venait d'annoncer « Canari : abc adresses
  max » (doctrine `parseSourceArg`, appliquée ici après revue).
- **`workflows-alerting.test.ts` partitionne par parse YAML** (au lieu d'un
  `>= 8` implicite) : 1 réutilisable + 3 appelants + 7 workflows à steps + 3
  exemptés, liste attendue EXPLICITE et exhaustive. Nouvelles assertions : un
  appelant délègue bien au réutilisable, son `with.source` est cohérent avec le
  nom du fichier, `secrets: inherit` et `permissions.issues: write` sont
  présents, et le cron cité par `workflow_run` porte le `name:` EXACT d'un
  `ingest-*.yml` existant (un nom faux = drain auto jamais déclenché, silence
  total) ; chaque source de `notify-pending-geocode` (`SOURCES`, désormais
  exporté) a un drain qui la referme. Le corps bash du step de drain est
  EXÉCUTÉ par le test (extrait du YAML, invocation du script stubbée, `bash -e`
  comme le runner) sur 6 combinaisons code de sortie × canari : la tolérance
  n'avale ni l'exit 3 (`apiFailures`), ni l'exit 1 (fatal), ni un exit 2 HORS
  canari, qui rendraient un drain cassé VERT.
- **Le code de sortie 2 d'un canari (`--max`) vaut succès pour les TROIS
  sources** (décision 2026-09-06), l'input `tolerate-canary-backlog` disparaît :
  le script ne peut renvoyer 2 que sous `--max` (`remaining > 0` exige la
  troncature), c'est donc l'issue nominale d'un canari — le rougir ouvrait une
  issue `backfill-failure` et envoyait un email pour un comportement attendu.
  Seul FINESS le tolérait, par accident des copies successives. **Prouvé en conditions réelles le 2026-09-06** : les trois
  appelants lancés en canari (`max=5`) → 3 runs verts, steps de fermeture et
  d'alerte présents et skippés ; drain Ameli complet (run 34036070910) → issue
  de test #79 (`pending-geocode,ameli`) **fermée automatiquement**
  (`state_reason: completed`), commentaire posé et step de contrôle affichant
  « Fermeture pending-geocode : closed ».

## [0.29.0] — 2026-09-06 — FINESS phase 2 : géocodage BAN du résiduel (+2 720 points, couverture 94,97 % → 97,57 %), libellés de catégorie source unique SMT/ANS, vigie post-cron « run vert mais donnée malade » (issue + email), planchers relatifs Ameli/RPPS/IRIS

> Surface MCP : 13 référentiels / 36 outils inchangés. Deux migrations appliquées en prod (`20260906T120000`, `20260906T140000`), premier run réel de la pose BAN le 2026-09-06, chaîne d'alerte (issue #76 + email) exercée en conditions réelles. PR #70, #73, #74, #77.

### Added

- **Vigie post-cron « run vert mais donnée malade »** (backlog FINESS phase 2,
  item 8) — `scripts/ingest/notify-ingest-anomaly.ts` + composite
  `.github/actions/notify-ingest-anomaly`, câblée `if: success()` +
  `continue-on-error` sur les 5 workflows `ingest-*`. Deux anomalies qu'un cron
  en code 0 ne signalait à personne : un run **`partial`** (canary manquant,
  matview non reconstruite — le canary FINESS a échoué quatre mois en `success`)
  et une **source tarie** (skips `same_checksum` en `success` au-delà de la
  cadence : le CSV DREES mort le 20 juillet, vu en septembre). Règle d'âge =
  **les mêmes fonctions** que `data_freshness` (`REAL_INGEST_STATUSES`,
  `lastDataChangeIndex`, `ageInDays`, `INGEST_CADENCE`, factorisées dans
  `src/storage/ingest-log.ts`) : le témoin exposé au caller MCP et l'alerte ne
  peuvent pas diverger. Issue GitHub idempotente (labels `ingest-anomaly,<source>`)
  puis **email Resend à l'ouverture seulement** — une source gelée le reste des
  semaines, un mail par cron serait la fatigue d'alerte que la vigie combat.
  Wording composé dans le script, jamais côté YAML. Best-effort de bout en bout,
  lecture DB en échec = log LOUD sans alerte. Garde-fou
  `workflows-alerting.test.ts` (5 crons, `source` = valeur réelle de
  `ingest_log.source`, `ameli_ps` et non `ameli`). Premier passage à blanc
  contre la prod le 2026-09-06 : Ameli et CDS byte-identiques depuis le
  2026-08-17 (2 skips, 19 jours > 14) — la vigie alertera au cron du 7 septembre.
- **Composite `upsert-ops-issue`** — émetteur UNIQUE d'issue idempotente
  (pendant de `send-ops-email`), `outcome` tri-état `created | commented |
  failed` (défaut pessimiste) et issue de REPLI sur appelant fautif, jamais un
  abandon ; consommée par `notify-ingest-anomaly` (email si `outcome !=
  'commented'` : un canal issue en panne n'éteint plus l'email) et
  `notify-pending-geocode` (wording email + issue déplacé en TS testé,
  `composePendingMessage` — plus aucun texte composé en YAML : un heredoc bash
  multi-ligne y avait cassé le parse de la composite pendant la revue, invisible
  du garde-fou textuel → **test de parse de tout `.github/**/*.yml`**, devDep
  `yaml`). `writeGithubOutput` (heredoc, **délimiteur aléatoire par appel** :
  les valeurs transportent désormais du texte libre venu de la base) monté dans
  `shared.ts`. La vigie crie (`::error::`/`::warning::`) ses angles morts :
  aucune ligne `ingest_log` sur un cron réussi, ligne de tête venue d'un autre
  run, lecture impossible, crash hors script (`|| echo "::error::"`).

- **FINESS : géocodage BAN du résiduel sans point** (backlog FINESS phase 2,
  item 1). Mesure prod du 2026-09-06 (détail : en-tête de la migration
  `20260906T120000`) : 5 269 EGE sans point sur 104 734, dont 4 622 avec une
  voie (4 251 clés distinctes) et 647 sans voie — jamais géocodables, pas de
  centroïde dans `finess.geom` ; l'ANS ne fournit aucune `cleInInteropBAN` sur
  ce résiduel. Même mécanisme que RPPS/Ameli : le cron POSE depuis le cache
  (`ingest_apply_finess_ban_join`, étape 4b-bis après le repli
  `previous_ingest`, un seul UPDATE mesuré 454 ms, précision
  `ACCEPTED_PRECISION_TYPES` seulement — parité testée avec le TS —,
  provenance `raw.geom_source = 'ban_address'` ajoutée au vocabulaire fermé
  `GEOM_SOURCES` et PROPAGÉE par le repli au cron suivant), le drain
  `ban-backfill.mjs --source finess` REMPLIT le cache (RPC jumelles
  `finess_eligible_rows_after_id` — curseur TEXTE sur `num_finess`, sentinelle
  NULL — et `finess_count_ban_eligible_rows`, prédicat écrit UNE fois dans
  `finess_is_ban_eligible`), déclenché en `workflow_run` après chaque cron
  FINESS (`ban-backfill-finess.yml`, canari `--max` sans fausse alerte). Clé
  d'adresse = `voie` seule via le même wrapper des deux côtés. Sentinelle
  « 0 posé alors que des lignes sont éligibles » → `partial` + trace en base
  (`evaluateBanJoinOutcome` partagée avec RPPS) ; la diff expose
  `staging_no_voie` et la provenance par source ; garde curseur dans le
  backfill (colonne absente ou non croissante → throw, plus jamais une 1re
  page en boucle) ; `parseRpcCount` exige un entier ≥ 0 sur les deux branches.
  Droits : REVOKE FROM PUBLIC/anon/authenticated (le premier apply laissait un
  UPDATE SECURITY DEFINER exécutable par PUBLIC — corrigé en revue).
  **Prouvé le 2026-09-06** : drain complet 3 887 adresses géocodées (2 297
  acceptées, 762 score < 0,5, 828 non résolues, 0 échec d'hôte) ; dry-run
  FINESS sans swap : **2 720 points posés**, couverture géo **94,97 % →
  97,57 %**, 0 point déplacé, diff propre. Servis au cron du 15 septembre (ou
  via workflow_dispatch « Ingest FINESS » avec force). Le contrat
  `etablissement_finess` de `geo_precision` dit désormais la vérité (point
  ANS, BAN ou hérité — jamais un centroïde).
### Fixed

- **Sentinelle de la pose BAN FINESS : dénominateur corrigé** (post-mortem du
  second run forcé du 2026-09-06, run #34023827629, issue #76). Elle comparait
  « 0 posé » aux ÉLIGIBLES ; or au second run tout le posable l'était déjà
  (propagé par le repli) et les 1 902 éligibles restants étaient des rejets BAN
  → run marqué `partial` à tort, vigie déclenchée pour rien (la chaîne d'alerte
  a donc été prouvée de bout en bout en conditions réelles : issue + email).
  Nouveau dénominateur = `finess_count_ban_posable` (migration
  `20260906T140000`, même jointure et même filtre de précision que la pose,
  parité testée) : `posé < posable` → `partial` + trace ; `posable = 0` →
  « 0 posé » attendu, info. Vérifié en prod : 0 posable / 1 902 éligibles.

### Changed

- **`MIN_GEOM_COVERAGE` 0,93 → 0,95** sur la baseline du premier run réel avec
  pose BAN (2026-09-06, run #34023554047 : 97,57 %, 2 720 points posés, swap
  fait). À 0,93 la perte TOTALE de la pose (retour à 94,97 %) passait en
  `success` ; le seuil est désormais baseline − 2,5 points. Fixtures de test
  alignées sur l'état post-pose ; seuil sur mesure, jamais par extrapolation.
- **Libellés de catégorie FINESS : source unique SMT/ANS** (backlog FINESS
  phase 2, item 7 — décision produit). La lib (`FINESS_CATEGORIES`,
  `libelleCategorieFiness`) dérive désormais ses libellés du même module que
  l'ingestion écrit dans `finess.categorie_libelle` :
  `src/sante/finess-categories-labels.ts`, GÉNÉRÉ par
  `pnpm finess:refresh-categories` (`refresh-finess-categories.ts`, TS testé,
  reproductible byte à byte — ordre SMT, format Biome, marqueur
  `@generated-count` relu par la garde anti-rétrécissement ; l'ancien `.mjs`
  écrivait un JSON et sa garde comptait 0 ligne après passage de Biome).
  Avant : copie DREES de mai 2026, **32 libellés divergents sur 101** —
  réforme « services autonomie » (`460` → « Service autonomie aide (SAA) »,
  `209` → SAAS), `228` → « Centre de Santé Sexuelle », `108` étiqueté « C.H.U. »
  alors que le code désigne un établissement de convalescence (déplacé de `mco`
  vers `ssr`, 0 établissement en prod). Les tools MCP servent déjà le libellé
  de la base (SMT) : seuls les consommateurs npm de la lib voient bouger ces 32
  libellés. `finess-categories.ts` ne porte plus que les décisions produit
  (familles, `autre` délibéré) ; les codes exposés en DÉRIVENT, et chaque code
  cité doit avoir un libellé connu — vérifié par le **compilateur**
  (`satisfies readonly CodeConnu[]`), plus par un test. L'ingestion expose
  l'âge de la nomenclature à chaque run et prévient au-delà de 180 jours
  (`nomenclatureAgeDays`, les codes relibellés étant invisibles de
  `missingLabelCounts`).
  - **Breaking (0.x)** : `FINESS_CATEGORIES` vaut `Record<FinessCategorieCode,
    string>` (plus de libellés littéraux typés : un rafraîchissement SMT ne doit
    pas être un breaking de type) ; le code `600` (doublon de `252`, 0
    établissement, absent du SMT) sort de `FinessCategorieCode` et de
    `handicap_adultes` ; `libelleCategorieFiness` couvre les 429 codes de la
    nomenclature (101 avant) — `undefined` signifie « inconnu du SMT », plus
    « hors catalogue » : nouveau garde `isFinessCategorieCode` pour ce sens.
    `619` (seul porteur de la famille `imagerie`, absent du SMT) est conservé
    par décision produit dans `HORS_NOMENCLATURE_LABELS` (lib-only).
- **Plancher de lignes RELATIF à la dernière ingestion réelle pour Ameli, RPPS
  et CDS** (backlog FINESS phase 2, item 5) — `assertStagingRowBand` +
  `getLastRealIngestRowCount` (`shared.ts`), bande par défaut `[0,9 ; 1,3]`
  appliquée APRÈS les bornes absolues. Le plancher absolu tolérait une perte
  silencieuse de 85 K PS Ameli (400 K pour ~465 K réels), 230 K lignes RPPS
  (2,0 M pour 2,28 M) et CDS n'en avait aucun calibré (2 000 pour ~3 560).
  Référence discriminée `known | none | unavailable` (`row_count` du dernier
  `success`/`partial` sans `skip_reason`, `parseRpcCount`) : `none` (première
  ingestion) = warn simple ; `unavailable` (`ingest_log` illisible, contrat
  cassé) = garde DÉSACTIVÉ sur ce run, annoté `::warning::` sur la page du run,
  jamais un faux refus. IRIS l'applique au bloc
  contours (le seul dont `ingest_log` porte le volume), avant le swap. FINESS
  garde son diff staging ↔ prod (`REMOVED_MAX_RATE`), mécanisme plus fin déjà
  en place. Client `ingest_log` mémoïsé (4 appelants par cron désormais).
- **IRIS : signature d'archive en pré-validation** (backlog FINESS phase 2,
  item 6) — les 4 téléchargements passent par `preValidateFile` avec
  `SEVENZIP_MAGIC` (contours IGN) / `ZIP_MAGIC` (RP, FILOSOFI INSEE) au lieu du
  seul `assertMinSize` : une page de maintenance de 2 Mo servie en 200 est
  rejetée en `pre_validate` avec le nom du fichier, plus un diagnostic 7z
  illisible dans `extractArchive`. `PreValidateConfig.label` préfixe désormais
  tous les messages (taille, en-tête, signature).

## [0.28.0] — 2026-09-06 — FINESS : la source DREES s'était tarie, remplacée par le flux ANS quotidien (+2 816 DOM, +6 064 géolocalisés, 6 119 fermés évacués), fraîcheur honnête (`data_age_days`), canary en `partial`, politique de validation testée

> Surface MCP : 13 référentiels / 36 outils inchangés ; `data_freshness` expose trois champs de plus (`last_data_change_at`, `data_age_days`, `expected_max_age_days`). Deux migrations appliquées en prod (`20260905T210000`, `20260905T213000`), deux runs réels le 2026-09-05, PR #69 revue `/review-fix` complet.

### Changed

- **FINESS : migration de la source DREES (CSV, flux arrêté le 20 juillet 2026)
  vers le flux ANS « nouvelle génération » (JSON.gz quotidien, dataset data.gouv
  `finess-structures-1`)** — `scripts/ingest/finess.ts` réécrit ; mapping pur
  `finess-ans-parse.ts` testé sur 6 EGE réels ; nomenclature TRE_R397 figée
  (`finess-categories-labels.json`, 428 libellés, `refresh-finess-categories.mjs`).
  Post-mortem : dernier millésime DREES au 04/05/2026, sept runs `same_checksum`
  en `success` de juin à septembre — données figées quatre mois sans aucun signal.
  Inventaire et décisions : `docs/plans/finess-migration-ans.md`.
  - Périmètre = EGE en service (`etatObjet = "A"`, sans `dateFermeture`) :
    104 734 le 2026-09-05 contre 93 403. **DOM enfin couverts** (+2 814 : Réunion,
    Guadeloupe, Martinique, Guyane, Mayotte…) — le parseur CSV les skippait
    (`dom_unsupported`) alors que le schéma les accepte depuis V0.3.
  - Pièges du flux, mesurés et testés : adresse géographique = `usageAdresse "03"`
    (jamais `adresse[0]`, 2 294 EGE ont l'accueil devant) ; **deux paires de
    coordonnées dont le système WGS84 / Lambert 93 s'inverse d'un enregistrement
    à l'autre** (57 930 / 20 499) → `resolveCoordinates` détecte par plage de
    valeurs ; parsing en flux obligatoire (715 Mo décompressés > limite de chaîne V8).
  - Géolocalisation en cascade : coordonnées ANS (74,9 %) → repli `previous_ingest`
    (RPC `ingest_apply_finess_geom_previous` : point de la prod par `num_finess`,
    provenance tracée `raw.geom_source`) → NULL. Pas de centroïde commune : le
    cron RPPS recopierait `finess.geom` en `finess_join` (tier précis).
    `MIN_GEOM_COVERAGE` relevé de 0,8 à 0,95.
  - Nouveaux garde-fous : signature gzip en pré-validation ; **diff staging ↔ prod
    avant swap** (`ingest_finess_staging_diff`, bloque si > 10 % des établissements
    prod disparaissent) ; débordements de colonne mis à `null` et comptés, jamais
    tronqués (un téléphone à deux numéros, 21 caractères, a fait échouer le premier
    dry-run en 22001) ; `FINESS_DRY_RUN=1` (pipeline complet, arrêt avant swap).
  - Nouveaux champs dans `raw` (matière phase 2) : `siret`, `cle_ban`, `score_ban`,
    `geom_source` (`ans` | `previous_ingest` — la disposition des paires
    WGS84/Lambert n'est qu'un compteur de diagnostic, pas une provenance).
    Dépendance dev `stream-json` (non publiée : `scripts/` hors `dist`).
  - Revue `/simplify` (4 angles) : `preValidateFile` de `shared.ts` généralisé —
    en-tête CSV **ou** signature binaire (`magicBytes`, `GZIP_MAGIC`), un seul
    point de vérité pour la phase et le message ; étape de reprojection Lambert
    retirée (morte par construction : le parseur ne renseigne le Lambert que
    quand le WGS84 existe) ; `parser.asStream({ streamValues: false })` (le
    parser émettait 4 tokens par scalaire dont 3 jetés) + tampons 1 Mo ;
    `BATCH_SIZE` 500 → 1 000 (aligné RPPS) ; contraintes de colonnes en un
    seul prédicat par champ (`COLUMN_RULES`) **gardées par un test de parité
    DDL ↔ règles** (`finess-column-rules-parity.test.ts`, même famille que
    `staging-parity`) ; validateurs partagés au lieu de copies locales
    (`isValidCodeInsee` — plus strict que la regex inline, rejette `99xxx` —,
    `deptFromCodeInsee`, `parseRpcCount`) ; `num_finess` validé (`CHAR(9)`,
    Corse `2A`/`2B`) ; caractères de contrôle `\x00-\x1f` retirés comme côté
    CSV (`getNonEmpty`) ; `countStagingWithGeom` supprimé (la diff porte déjà
    la couverture). Dry-run forcé après revue : staging strictement identique
    à la prod (`added/removed/lost/moved = 0`), **52 s au lieu de 91,8 s**.
- **Politique de validation extraite en fonctions pures testées**
  (`scripts/ingest/finess-validate.ts`, revue angle altitude) : les huit
  décisions qui autorisent ou refusent le swap (volume, anomalies structurelles,
  coordonnées inexploitables, débordements, nomenclature, couverture géo,
  disparitions, `lost_geom`) vivaient en ligne droite dans `main()` sans aucun
  test — alors que le parseur avait été extrait pour être prouvable. Tests
  (`finess-validate.test.ts`) sur les chiffres réellement mesurés : le run réel
  passe, chaque garde se déclenche sur une dérive plausible, une base vide ne
  bloque pas. `main()` ne fait plus que l'orchestration. Bornes de détection
  WGS84 élargies au domaine complet (le Pacifique — Wallis -176°, Polynésie
  -150°, Nouvelle-Calédonie 166° — était exclu par une emprise « France » qui
  n'apportait rien à la détection ; seul (0, 0) reste rejeté).
- **Deux angles morts fermés par la revue (silent-failure-hunter)** : (1) une
  `categorie_code` nulle n'était comptée nulle part — 32 lignes en prod ce soir
  sans signal, et une encapsulation du code par l'ANS (tableau, comme
  `typeBudget`) aurait mis 100 % des tools par famille à 0 en `success` →
  compteurs de contenu (`nullCategorieCode`, `emptyRaisonSociale`) seuillés à
  1 % ; (2) **`lost_geom = 0` était une tautologie** (le repli `previous_ingest`
  remplit exactement l'ensemble compté, juste avant la diff) et `moved_gt_500m`
  était calculé sans jamais être évalué — depuis le domaine WGS84 complet, une
  inversion lat/lon upstream aurait passé avec couverture 100 % → garde
  `MOVED_MAX_RATE` 20 % sur les établissements communs (6,2 % le jour de
  migration, 0 ensuite), `lost_geom` requalifié en garde du repli. Types :
  `ParsedEge` discriminé par `kind`, `FinessRawExtras` + `GEOM_SOURCES`
  (source unique de `raw.geom_source`, parité SQL testée), `ResolvedCoordinates`
  en union (`point` ⟺ `layout`), `magicBytes` tuple non vide.
- **Suite de la passe 1 (code-reviewer, silent-failure-hunter, types)** :
  **un échec de canary marque désormais le run `partial`** dans
  `runAndRecordCanary` (toutes sources) — preuve prod : `130786049` en échec à
  chaque run du 15 mai au 1ᵉʳ septembre en `status: success`, le workflow
  n'alertant que sur `failure()` ; `present` (signal de dérive des coordonnées)
  jugé sur les chaînes brutes, pas les valeurs parsées (un passage à la virgule
  décimale serait « absent » au lieu d'« inexploitable ») ; `staleness_days`
  aligné sur `data_age_days` (`partial` = donnée servie, sinon les deux âges
  s'inversent) ; nomenclature : fatal si > 1 % de lignes sans libellé ou > 50 %
  en famille « autre », et `refresh-finess-categories.mjs` refuse d'écraser le
  fichier sous 95 % du compte courant (SMT partiel) ; erreur gunzip/JSON
  classée `copy` (plus « programming bug » en `validate`), `pmej[null]` rejeté
  explicitement ; `FINESS_DRY_RUN=1` refusé sous `GITHUB_ACTIONS` (run vert
  sans trace) et force le pipeline complet (jamais de ligne `ingest_log`) ;
  un checksum identique sur ce flux **quotidien** est logué comme publication
  ANS gelée, pas comme « rien de neuf ».
- **Centroïdes commune BAN refusés dans `finess.geom`** (revue, code-reviewer,
  prouvé prod : 186 lignes) : l'ANS livre des points dont la clé
  d'interopérabilité BAN est un code INSEE nu (`01053`, résultat
  `municipality`) avec un `score_ban` ≈ 0,94 — un gate par score ne les
  verrait pas (doctrine `ban-acceptance-precision-tier`) — et le cron RPPS
  recopie `finess.geom` en `finess_join`, tier précis. Clé sans `_` → point
  refusé (repli `previous_ingest` pour les établissements connus), compté et
  logué. Aussi : périmètre (fermé/inactif) contrôlé AVANT l'identité (les
  archivés sans identifiant ne pèsent plus sur un taux calculé sur les actifs),
  libellé de catégorie dérivé de la valeur retenue, `staging_rows ≠ inserted`
  fatal (staging polluée), breakdown `staging_geom_source` fail-loud, flux gelé
  tracé dans `ingest_log` (`appendLogMessage`) en plus du log Actions.
- **Contrat `data_freshness` porté jusqu'au boundary** (revue, angle altitude) :
  `DATA_FRESHNESS_OUTPUT_SCHEMA` expose `last_data_change_at` / `data_age_days`
  et **`expected_max_age_days`** — `INGEST_CADENCE` devient une donnée
  (`{ hint, maxAgeDays }`) au lieu d'une prose, la règle d'alerte est une
  comparaison (`data_age_days > expected_max_age_days`) exposée dans chaque
  ligne plutôt qu'une consigne recopiée dans la description du tool. Cette
  description disait encore « FINESS DREES (bimestriel) » et instruisait
  d'alerter sur `staleness_days > 90` — le champ que le post-mortem venait de
  prouver trompeur. `panorama_implantation_complet` affiche « maj
  `last_data_change_at` ».
  - **Preuve (2026-09-05, trois dry-runs puis run réel en 91,8 s, swap + canary
    5/5 + rebuild `finess_hosted_activities` 19,9 s)** : 104 734 établissements
    (+17 450 nouveaux, −6 119 retirés — échantillon de 400 : **tous fermés dans le
    flux ANS, 387 avant mai 2026**, le CSV DREES servait des établissements fermés
    depuis 2010), **99 463 géolocalisés contre 93 401 (+6 062)**, **`lost_geom = 0`**
    (aucun établissement existant ne perd son point ; les 5 271 sans point sont
    tous nouveaux — 3 797 métropole, 1 474 DOM — à géocoder en phase 2), 2 816 DOM,
    5 395 points déplacés de > 500 m (médiane 1,3 km, max 98 km, aucun aberrant).
    `MIN_GEOM_COVERAGE` fixé à 0,93 sur la baseline mesurée 94,97 % ; la
    non-régression est gardée par `MOVED_MAX_RATE` (cf. plus bas — `lost_geom`
    s'est révélé tautologique). **Run réel n°2 avec le code final après revue :
    `success` en 69 s**, 186 centroïdes commune refusés et repris par le repli,
    canary 5/5. Détail : `docs/plans/finess-migration-ans.md` § 6.
- **Fraîcheur honnête (`data_freshness`, `src/storage/ingest-log.ts`)** :
  `last_data_change_at` / `data_age_days` = dernier run ayant réellement changé la
  donnée (`success`/`partial` sans `skip_reason`). `staleness_days` annonçait
  4 jours pour une donnée FINESS de 113 jours ; il reste exposé (il répond à une
  autre question). Test rejouant la séquence réelle d'`ingest_log`.

### Fixed

- **`FORCE_REINGEST` inopérant sur FINESS** : le script ne transmettait pas `force`
  à `shortCircuitIfSameChecksum` (Ameli, RPPS et IRIS le font) et le workflow
  n'avait ni input `force` ni env `FORCE_REINGEST` — un forçage ops y était
  ignoré en silence. Câblé sur le modèle d'`ingest-rpps.yml` (`inputs.force`,
  jamais `github.event.inputs.force`). Découvert en relançant un dry-run après
  le run réel : même checksum, court-circuit… malgré le flag.
- Canary FINESS `130786049` (« Timone ») n'a jamais existé dans FINESS — en échec
  logué à chaque run depuis le 2026-05-15 ; remplacé par `130783293` (APHM Hôpital
  la Timone). Description de `750100166` corrigée (site Cochin, pas Pitié).

## [0.27.0] — 2026-09-05 — Ingestion plus robuste : géocodage BAN sur deux hôtes avec repli, 9 305 rejets périmés récupérés, positions RPPS affinées (repli FINESS), cron RPPS fiabilisé, observabilité non-bloquante

> Regroupe tout le travail depuis la 0.26.3 (juin → septembre 2026). Surface MCP inchangée : 13 référentiels / 36 outils.

### Added

- **Client BAN bulk : deux hôtes avec repli (`BAN_BULK_HOSTS`,
  `src/core/ban-bulk-client.ts`)** — emprunt à 1001 feuilles, mesuré prod
  2026-09-05 (`docs/plans/ban-emprunts-1001-feuilles-mesure.md`). Le client de
  masse n'avait QU'UN hôte, `api-adresse.data.gouv.fr`, que la doc officielle
  déclare déprécié (« décommissionnée fin Janvier 2026 », encore servi). Désormais
  **Géoplateforme IGN en tête** (`data.geopf.fr/geocodage/search/csv/`, successeur
  officiel, même hôte que `geocode_adresse`) et api-adresse en repli : 5xx / erreur
  réseau / timeout → tentative suivante sur l'autre hôte, l'hôte qui répond devient
  l'hôte de départ des chunks suivants (sticky, promu seulement quand son corps a
  été LU ; changement loggé). Un 4xx non-retryable (404 chemin changé, 410
  décommissionné) ou un corps 200 illisible (page de maintenance) = panne d'hôte
  possible → l'autre hôte une fois (revue : sans ça, l'hôte décommissionné restait
  sticky et le run échouait à 100 % avec un hôte sain inutilisé). **Parité
  prouvée** : 1 000 adresses RPPS réelles → 1 000 résultats identiques
  (`result_id`, coords, score, type) sur les deux endpoints. Un 429 ne bascule pas
  (quota de l'hôte). `BanGeocodeBatchOutcome` expose `chunksByHost` /
  `hostSwitches` / `rateLimitRetries`, repris dans la ligne `DONE:` du backfill (un
  run servi par l'hôte déprécié ou ralenti par le quota se voit). Attente 429
  interruptible par le signal caller. `GEOPF_GEOCODAGE_BASE_URL` (`core/geopf.ts`)
  partagé avec `geocode_adresse`. Tests : 10 cas (ordre figé, réseau KO, 5xx, 404,
  corps illisible, double panne, double 404, 429 avec/sans header, abort pendant
  l'attente).
- **429 : `Retry-After` respecté, barème 2 s / 4 s / 8 s sans header** (avant :
  backoff 0,5/1/2 s qui ignorait le header et retapait dans le quota).
  `parseRetryAfterSeconds` exporté de `core/http.ts` (source unique, `fetchJson`
  inchangé : défaut 5 s) ; header présent mais illisible ou écrêté (> 60 s) →
  `console.warn` ; un entier seul est lu comme secondes, tout le reste comme
  HTTP-date (« 21 Oct … » ne vaut plus 21 s).
- **Mesure des deux autres emprunts — non retenus, chiffres dans le plan** :
  vérifier le libellé rendu (numéro + rue) avant d'accepter = **~1,5 %** de vraies
  mauvaises rues sous score 0,7 et ~0,2 % au-dessus (≈ 1 600 clés sur 424 000 ; un
  juge strict jetterait 2 justes pour 1 fausse à cause des pluriels, graphies et de
  la corruption RPPS `TH`→`E`) ; nettoyer BP/CS/TSA/cedex/parenthèses = **96
  lignes** RPPS concernées après le repli FINESS 5c-bis, +1 à +3 acceptées sur 900
  rejetées. Pas de module BAN partagé avec 1001 feuilles (décision).

### Fixed

- **Backfill BAN : 9 305 rejets PÉRIMÉS (gate `score ≥ 0,7` du 2026-05-18, assoupli
  à 0,5 le 2026-05-19) restaient figés par le cap de tentatives** (prouvé prod
  2026-09-05 : toutes à `ban_attempt_count = 3`, `geocoded_at` 2026-05-18, portant
  **15 903 lignes `rpps`** au centroïde commune = 22 % des 71 211 centroïdes, plus
  des lignes Ameli via le cache partagé ; échantillon de 248 re-géocodées → 247
  acceptées). Le cap protège d'une adresse durablement irrésolue, pas d'un
  changement de règle. Fix `scripts/ban-backfill.mjs` : `isStaleRejection` re-soumet
  malgré le cap une clé `rejected_low_score` dont le cache porte encore un résultat
  que la règle courante accepterait — règle lue via le prédicat **partagé**
  `meetsBanAcceptanceGate` (`core/ban-bulk-client.ts`, source unique du gate
  score + précision, consommé aussi par `parseBanCsvResponse` : la copie de règle
  qui avait divergé une fois ne peut plus diverger) ; plafond
  `BAN_STALE_RESUBMIT_CAP` = une tentative au-delà du cap (convergence par
  construction, testée) ; règle et type de ligne `GeocodedCacheRow` typés dans
  `core/geocoded-cache-row.ts` (le `.mjs` n'est pas sous `tsc` : un renommage de
  champ RPC y dégraderait en `undefined` muet) ; compteurs `staleResubmitted`
  (compté APRÈS la borne `--max`, sur la liste réellement soumise), `staleDeferred`
  (+ warn : un canari `--max` diffère TOUS les périmés, qui sont en queue de tri),
  `staleRerejected` (+ warn : re-soumis puis re-rejeté sous la règle courante — 1er drain prod 2026-09-05 : 83 sur 8 616, la BAN ayant évolué depuis mai) ;
  garde de contrat : RPC sans les champs de gate → warn explicite + détection
  désactivée (jamais un « 0 stale » muet). `geocoded` compte désormais les clés
  réellement traitées (plus la taille de la tranche, qui incluait les chunks en
  échec). La RPC `rpps_geocoded_cache_lookup` expose `result_score` /
  `result_type` / `ban_last_status` (migration `20260905T180000`, **appliquée prod
  2026-09-05** via MCP, additive). **À déclencher après merge** : workflows
  `Backfill BAN RPPS` puis `Backfill BAN Ameli` (manuel, **sans `max`** : un canari
  `--max` sert d'abord les clés jamais vues et diffère tous les périmés — le log le
  dit) ; les coords sont posées dans `rpps` au prochain cron (`ban_join`), par
  design. Limite connue : les jauges SQL `*_measure_ban_to_geocode` comptent
  encore « cap atteint = fait » (backlog P3, fenêtre courte et auto-fermante).

- **RPPS : ~54 K lignes de professionnels rattachés à un établissement FINESS
  géolocalisé restaient au centroïde de commune** (step 5c-bis
  `ingest_apply_rpps_finess_centroid_fallback_batch`, migration
  `20260905T140000`, prouvé prod 2026-09-05 sur la table post-swap : 70 677
  lignes `commune_centroid` avec `num_finess`, 57 462 dont l'établissement a un
  `geom` dans `finess`, dont **3 857 dans une AUTRE commune que celle déclarée**
  — exclues par une garde `f.code_insee = b.code_insee`, sinon « Dr X, ville B »
  pointé en A → **53 605 lignes corrigées**, zéro incohérence). Cause :
  l'enrichment FINESS (5b) ne vise que les lignes SANS geom (commune
  introuvable) ; une ligne à commune reconnue reçoit le centroïde puis dépend du
  cache BAN, or les adresses d'établissements (nom de structure devant
  l'adresse, CS/BP, cedex) se géocodent mal → la position exacte de l'hôpital
  était dans notre table et jamais utilisée (ex. la ligne CHU d'un médecin
  mixte au centre des Abymes). Fix : après ban_join (BAN housenumber reste
  prioritaire sur le point FINESS DREES) et avant le re-ANALYZE, une RPC keyset
  jumelle de ban_join pose `finess.geom` + `geom_source='finess_join'` (jointure
  via cast explicite côté texte `::CHAR(9)` + `length(num_finess) = 9` — le cast
  TRONQUE en silence, une dérive amont matcherait un établissement réel mais
  faux ; `SET statement_timeout 55s` ; ~8 lots de 10 K, ~4,5 s/lot mesuré) ;
  `code_insee`/`code_departement` inchangés. Ces lignes entrent dans le GiST
  partiel `precise` de `rpps_in_radius`. **Step BEST-EFFORT** (même classe que
  le re-ANALYZE 5d) : toute erreur → warn + `partial` + trace, jamais de throw
  — un run aux données bonnes ne meurt pas pour un raffinement de précision ;
  **aucun COUNT PostgREST préalable** (trouvé en revue, mesuré prod : 4,4 s sur
  table propre sous un budget hérité de 8 s → 57014 sur la staging ballonnée
  post-ban_join → run tué avant le swap) : borne de convergence =
  `stats.inserted`, la garde réelle est la non-progression du curseur.
  **Effet de bord assumé (mesuré prod)** : ces ~54 K lignes sortent de
  l'éligibilité BAN → **5 908 clés d'adresse distinctes (14 %) quittent le
  périmètre**, dont 3 697 déjà REJETÉES par la BAN qui ne seront plus jamais
  re-tentées (le rattrapage par changement de doctrine d'acceptation ne les
  verra plus) et 2 211 acceptées en cache (posées en `ban_address` par ban_join
  AVANT 5c-bis au prochain cron, donc pas perdues) ; `ban_eligible_distinct`
  chute d'autant au 1er run — ce n'est PAS un progrès BAN ; `to_geocode_distinct`
  (jamais-tenté, = 0 aujourd'hui) n'est pas affecté. Arbitrage : point FINESS
  ~50-100 m ≫ centroïde ~3 km, et la BAN a déjà échoué sur ces adresses
  d'établissement. La jauge 6d gagne au passage une trace `ingest_log` sur son
  échec (elle était NULL sur les 4 derniers runs sans qu'aucune ligne DB ne dise
  pourquoi), et le catch racine n'écrase plus les notes `partial` des steps
  best-effort (`appendLogMessage` au lieu de `=`). Dette
  voisine fermée dans la même passe : `rpps_count_ban_eligible_rows` n'avait
  PAS de `SET statement_timeout` (dernière RPC d'ingestion RPPS exemptée,
  ~5 s mesurés, passait par chance car appelée avant ban_join) → migration
  `20260905T150000` (corps VERBATIM + SET). Garde-fous :
  `rpps-finess-fallback.test.ts` (contrat SQL : keyset, prédicat + longueur,
  cast, même commune, liste SET verrouillée, GRANT ; câblage best-effort sans
  count, sentinelle audit) + `enrichment-statement-timeout.test.ts` (les 2 RPC
  dans l'invariant ≤ 55 s) + séquence `rpps.test.ts` (5c → 5c-bis → 5d).
  Preuve : RPC testée en prod sur table temporaire de session + run forcé du
  cron (cf. PR #66).

- **Crons : budget RPPS 60 → 120 min, alerte LOUD sur run tué (`cancelled()`)
  sur les 7 workflows ingest/backfill, relance de la jauge BAN sur 57014**
  (post-mortem prod 2026-09-05). Durée réelle du cron RPPS : 54 → 57 → 60 min
  entre mai et septembre (COPY ~18 min + enrichment FINESS ~4 min + **ban_join
  33-35 min réels**, pas les ~11 min extrapolés en mai d'un lot mesuré à vide ;
  CSV ANS +15 K lignes/mois). Conséquences prouvées : **le run 2026-08-05
  (#30981501695) a été tué à 60 min en plein ban_join, AVANT le swap — mois
  RPPS perdu en silence** (un timeout GitHub met le job en `cancelled`, pas
  `failure` → le step d'issue gardé par `failure()` n'a pas tourné ; le script
  tué en SIGTERM n'écrit pas de ligne `ingest_log` ; aucun email) ; le run
  2026-09-05 (#33954453629) a swappé à 59 min 59 s puis a été tué 5 s après →
  `conclusion=cancelled` → **drain BAN auto (`workflow_run`, gardé sur
  `success`) skippé** (7 048 adresses, drainées à la main le jour même).
  Fix, en 4 pièces :
  - `ingest-rpps.yml` : `timeout-minutes: 120` (GitHub facture le temps réel,
    pas le budget ; un run RPPS *hung* coûterait désormais 120 min de quota au
    lieu de 60 — 1 run/mois, prix accepté du filet) + **préavis de dérive de
    durée** (`RPPS_JOB_BUDGET_MINUTES`, miroir du YAML gardé par test) : au-delà
    de 60 % du budget, warn `DÉRIVE DE DURÉE` + annotation `::warning::` sur la
    page du run — la dérive 54→57→60 min s'était faite 4 mois sans aucun signal.
  - Composite `.github/actions/notify-ingest-failure` (issue + email, message
    discriminé par `job.status` passé en input : « run TUÉ, aucune ligne
    ingest_log, swap probablement non fait, relancer via workflow_dispatch »
    vs échec classique + causes fréquentes par source) branchée avec
    `if: failure() || cancelled()` sur **les 5 crons d'ingestion** (RPPS,
    Ameli, FINESS, CDS, IRIS — remplace 5 blocs `github-script` inline
    divergents), **les 2 backfills BAN** (qui n'avaient AUCUNE alerte, même
    sur `failure()`) **et `cleanup-stale-previous`**. **`actions/checkout`
    passe en PREMIER step** des 4 workflows qui avaient un preflight secrets
    avant lui (backfills, IRIS, cleanup) : l'alerte est une action LOCALE, lue
    dans le workspace — sans checkout, un preflight qui échoue rendait l'alerte
    MUETTE sur la panne même qu'elle doit rapporter (trouvé en revue). L'email
    est sous `if: always()` avec sujet de repli (un step issue mort durement ne
    tue plus le seul canal qui sort de GitHub) ; `job-status` validé dans le
    script (`required` n'est pas appliqué sur une composite). Le hint « run
    tué » ne dit PLUS « swap non fait » (septembre a swappé PUIS a été tué) :
    il renvoie vers la fraîcheur `rpps` vs `rpps_previous`, et le hint RPPS
    rappelle que le drain BAN auto a été sauté (`workflow_run` gardé sur
    `success`).
  - Composite `.github/actions/send-ops-email` = émetteur Resend UNIQUE
    (best-effort : jamais d'échec de step), consommé par `notify-ingest-failure`
    ET `notify-pending-geocode` (dont le `curl` inline est retiré ; ses outputs
    passent en heredoc délimité et son step issue sous `always() &&` — les 2
    canaux redeviennent indépendants). `curl --max-time 20 --retry 2` (dans
    un job annulé la fenêtre de grâce est bornée) ; **401/403 = `::error::`**
    (clé révoquée = panne SYSTÉMIQUE, toutes les alertes futures partiraient en
    silence) vs `::warning::` transitoire ; sujet vide = `::error::` + repli.
  - Jauge 6d `rpps_measure_ban_to_geocode` (`scripts/ingest/rpps.ts`) :
    `retryTransient({ maxRetries: 1, baseDelayMs: 60 s, isRetryableResult:
    isStatementTimeoutError })` — nouveau `src/core/pg-errors.ts`
    (`PG_STATEMENT_TIMEOUT` déplacé de `sante/db-helpers` avec ré-export,
    classifieur `isStatementTimeoutError(error: PgErrorLike | null)` — type
    STRUCTUREL, passer le résultat entier ou une string est une erreur de
    compilation ; `code` (`String()` défensif) puis regex sur
    `message`/`details`/`hint` en filet ; `PG_TRANSIENT_REBUILD_CODES` remplace
    les 2 Sets littéraux jumeaux de `rpps.ts`/`ameli.ts`). Prédicat de relance
    = allow-list `57014 || isTransientSupabaseError` (un blip transport résolu
    G5 est relancé aussi) ; après épuisement, le warn nomme l'hypothèse
    STRUCTURELLE (« si récurrent d'un cycle à l'autre → EXPLAIN à froid ») et
    `retryTransient` trace désormais `gave up on … after N attempts`. L'hypothèse
    « stats périmées » du fix 2026-07 est réfutée comme cause unique
    (re-ANALYZE 5d passé à 09:06:58, 57014 quand même à 09:08:34 pendant un
    checkpoint de 612 Mo ; la même RPC répond < 1 s à vide 20 min plus tard :
    contention I/O post-run). Le warn de `retryTransient` dit désormais le
    message de l'erreur relancée (« transient error on … : <message> »).
  Garde-fous : `scripts/ingest/workflows-alerting.test.ts` (itère sur TOUT
  `.github/` avec liste d'EXEMPTION explicite `ci`/`keep-warm`/`release` — tout
  nouveau workflow est présumé devoir alerter ; scalaires `if: >-` aplatis ;
  aucun `failure()` sans `cancelled()` ; les 8 workflows passent par la
  composite avec `job.status` + `issues: write` ; **checkout = 1er step** ;
  Resend appelé en un seul endroit, `--max-time`, 401/403 en `::error::` ;
  email `always()` + repli ; budget RPPS ≥ 120 ET parité avec
  `RPPS_JOB_BUDGET_MINUTES` ; `success()` conservé sur la notif BAN) +
  `src/core/pg-errors.test.ts` + wiring `rpps.test.ts`. Sémantique GitHub
  vérifiée doc + source du runner (steps `cancelled()` exécutés après
  annulation, `job.status` lisible dans `with:`, composite locale imbriquée,
  `success()` interne évalué sur l'action pas sur le job) et **prouvée par un
  run annulé à la main** (cf. PR). Leçon de la 1ʳᵉ preuve (run #33960886473) :
  le runner évalue `${{ }}` PARTOUT dans une composite, `description` d'input
  et `script` compris, et le contexte `job` n'y existe pas — la prose « passer
  `${{ job.status }}` » faisait échouer le CHARGEMENT de l'action (alerte
  muette) ; garde-fou « aucun `job.`/`secrets.` en expression dans une
  composite ». Différés (backlog) : dead-man's switch
  « run jamais démarré », sortie de la jauge du cron, handler SIGTERM
  `ingest_log` (piège `partial` : septembre a swappé PUIS a été tué),
  idempotence des issues d'échec.

- **`count_rpps_by_commune` rejoint le tier 15 s de statement_timeout**
  (migration `20260804T090000`, issue `FRANCE-DATA-MCP-M`, 2 events
  2026-07-30 — burst d'un même `panorama_sante_territoire` : 2 des 3 counts
  parallèles en 57014 sur cold-start). C'était la dernière RPC lookup restée
  au tuning serré 5 s de la décision 20260528, dont la prémisse « le
  keep-warm la protège » est réfutée prod : cadence réelle du keep-warm
  1-2 h (throttling GitHub des schedules, l'event tombe dans le trou
  15:04→16:43) et son ping ne chauffe que la commune 59009. Bilan 19 jours :
  8 RPC à 15 s = 0 event, la seule à 5 s = 3 events. `ALTER FUNCTION … SET`
  config-only (aucun corps touché) ; ⚠️ tout futur `CREATE OR REPLACE` de la
  fonction doit porter `15s` inline (la def V0.9 dit encore `5s`).

- **Un POST au body JSON malformé rend enfin un JSON-RPC `-32700 Parse error`
  et ne pollue plus Sentry** (`api/mcp.ts`, issue `FRANCE-DATA-MCP-1`, 7 events
  depuis le 2026-05-12). La discrimination V0.12.2 `err instanceof SyntaxError`
  dans le catch root ne matchait **jamais** en prod : le runtime Vercel
  (`/opt/rust/nodejs.js`) throw un `Error` **NU** de message `"Invalid JSON"`
  depuis le getter lazy `IncomingMessage.get [as body]`, pas un `SyntaxError`
  (inférence de l'époque, jamais vérifiée contre le runtime). Conséquences :
  (1) chaque payload malformé partait en `captureMcpError` avec
  `outcome=internal_error` — une faute caller comptée comme bug serveur, qui
  diluait l'invariant « 100 % des 500 capturés » ; (2) le re-throw laissait le
  runtime convertir sa propre erreur en **400 à corps VIDE**, donc le client MCP
  n'obtenait aucun objet `error` exploitable. Fix : la classification passe de
  la CLASSE de l'exception à son SITE — l'accès `req.body` (seul point de parse,
  lazy) est enveloppé dans un `try/catch` dédié → `console.warn` +
  `emit(outcome=bad_request)` + `400 {-32700}`. Le catch root ne discrimine plus
  rien : un `instanceof SyntaxError` à ce niveau masquerait au contraire un VRAI
  bug `JSON.parse` serveur. Reproduction prod (déterministe) :
  `curl -X POST …/mcp -H 'Content-Type: application/json' -d 'pas-du-json'`.
  Garde-fous `api/mcp-handler-parse-error.test.ts` : 3 cas dont la **forme
  réelle prod** (`Error` nu) et « exception hors accès body → Sentry préservé »
  (véhicule déplacé du getter `body` vers `headers`, sinon le test asserte
  l'inverse de la règle).
- **La jauge « adresses à géocoder » du cron RPPS ne timeout plus post-swap —
  re-ANALYZE 5d avant le swap** (`scripts/ingest/rpps.ts`). Au run prod
  #28733339515 (2026-07-05, 1er cron mensuel post-V0.25), la mesure
  `rpps_measure_ban_to_geocode` (6d, post-swap) a pris un 57014 à 55 s →
  email « mesure indisponible » sur un run pourtant SAIN (ban_join : 1 167 021
  posées). Cause : l'enrichment FINESS (5b) + le ban_join (5c) UPDATE ~1,6 M
  lignes APRÈS l'ANALYZE 5a → stats planner périmées (distribution
  `geom_source` : ~1,3 M `commune_centroid` avant pose → ~135 K après), et ces
  stats VOYAGENT avec la table au RENAME du swap (même OID) → la mesure
  planifie à l'aveugle (la même RPC répond <1 s une fois l'autoanalyze passé,
  prouvé prod). Fix : ré-appel de la RPC existante `ingest_analyze_rpps_staging`
  en étape 5d (post-ban_join, pré-swap) — zéro migration, zéro nouvelle
  surface SQL. BEST-EFFORT (≠ 5a fail-loud) : ne protège que la jauge 6d,
  elle-même best-effort — échec → `console.warn` + trace `ingest_log`
  (`appendLogMessage`), le run continue. Ameli n'est PAS exposé (sa mesure 5c
  tourne juste après son ANALYZE 5b, stats fraîches). Garde-fou : test de
  séquence `rpps.test.ts` étendu (5a→5b→5c→**5d**→6→**6d**, chaîne stricte).
- **Le flush d'observabilité (Sentry + Axiom) ne bloque plus la réponse client et
  ne perd plus d'events au timeout** (`api/_lib/observability.ts`, `api/mcp.ts`).
  Le `finally` du handler faisait `await Promise.allSettled([flushSentry(),
  flushMcpEventsToAxiom()])` : sur `@vercel/node` la réponse n'est libérée qu'à la
  résolution du handler, donc cet `await` **bloquait** la réponse jusqu'au timeout
  Axiom. Et le POST cross-Atlantique (Vercel EU → `api.axiom.co` US) dépassait
  régulièrement le timeout serré de **1,5 s** → l'event était **jeté sans retry**
  (`Axiom ingest error: timeout` ~1×/requête, prouvé prod) → metrics Axiom
  tronquées (un comptage d'utilisateurs réels sous-estimé). Nouveau point d'entrée
  unique `scheduleObservabilityFlush()` qui **déporte le flush en arrière-plan via
  `waitUntil` de `@vercel/functions`** : la réponse HTTP part AVANT le flush
  (**latence client ZÉRO**), la lambda reste vivante jusqu'à résolution (borné par
  `maxDuration`=60 s). Timeout Axiom relevé **1,5 s → 5 s** (devenu un plafond
  *background* indolore). Fail-soft total : `scheduleObservabilityFlush` ne throw
  JAMAIS (appelée dans un `finally`) ; si `waitUntil` est indisponible (hors
  runtime Vercel, ou régression) → fire-and-forget + alerte one-shot
  `console.error` + Sentry `observability_flush_degraded`, **gatée prod/preview**
  (silencieuse en dev/test où le throw est attendu). Garde-fous
  `api/mcp-handler-flush-background.test.ts` (déport via `waitUntil`, non-blocage
  prouvé par un puits qui ne résout jamais, fail-soft one-shot prod, silence dev).
  `@vercel/functions` ajouté en `dependencies` (import de valeur runtime). Mock
  `VercelResponse` factorisé dans `api/_lib/test-helpers.ts` (était triplicaté).
- **`duration_ms` des chemins meta (405 non-POST / 400 POST vide) corrigé**
  (`api/mcp.ts`). Ces early-returns passaient `start=0` à `emit` → la durée
  loggée valait `Date.now() - 0` = l'**epoch entier** (~1,7e12) au lieu de ~0 ms,
  faussant tout agrégat `duration_ms` Axiom (avg/percentiles). Un `requestStart`
  capturé en tête de handler est désormais passé à ces 2 `emit`. Garde-fou
  `api/mcp-handler-meta-duration.test.ts` (durée réaliste, jamais un timestamp).
- **Échec de deploy Vercel résolu — `.vercelignore` exclut les `*.test.ts` du
  build** (cause-racine PROUVÉE : `exceeded_serverless_functions_per_deployment`).
  Vercel transforme **chaque `api/*.ts` en fonction serverless**, fichiers de test
  compris ; le plan Hobby plafonne à **12**. `main` était à 11 fichiers `api/*.ts`
  (pile sous la limite) → ajouter ≥ 2 fichiers de test dans `api/` faisait passer à
  13 → deploy en échec à l'étape `patchBuild` (le 1ᵉʳ commit, +1 fichier = 12,
  passait ; les suivants, 13, échouaient — d'où l'« intermittence » trompeuse).
  `.vercelignore` (`**/*.test.ts` + le helper `test-helpers.ts`) retire les tests du
  build (ils ne sont importés par aucune fonction) → 3 fichiers `api/`, bien sous la
  limite. Désamorce la bombe pour tout futur test.
- **Les `*.test.ts` sont désormais typecheck par la CI + 83 erreurs de type
  latentes corrigées** (`tsconfig.api.json` + 17 fichiers de test). Trou de
  couverture indépendant (PAS la cause de l'échec deploy ci-dessus, contrairement à
  ce qu'une première analyse supposait) : les tests n'étaient typecheck par AUCUN
  tsconfig (la racine couvre `src/`, `tsconfig.api.json` excluait `**/*.test.ts`)
  → 83 erreurs de type latentes invisibles en CI locale/GitHub. Fix : retrait de
  l'exclusion `**/*.test.ts` de `tsconfig.api.json` (la CI les attrape désormais) +
  83 corrections **type-only** (casts `as`, retypes à la source — zéro `!`/
  `@ts-ignore`, comportement runtime inchangé, 1720 tests verts).

### Automatisation backfill BAN (RPPS + Ameli) — bouton Ameli (keyset id) + drain auto post-ingestion

#### Added

- **Bouton GitHub « Backfill BAN Ameli (manuel) »** (`.github/workflows/ban-backfill-ameli.yml`) —
  jumeau du bouton RPPS. Draine le résidu d'adresses Ameli au centroïde commune vers le cache
  partagé `geocoded_addresses` (appliqué au prochain cron Ameli via `ban_join`). `workflow_dispatch`
  + input `max` (canari) ; `concurrency.group: ingest-ameli` (jamais concurrent du swap atomique).
- **RPC `ameli_eligible_rows_after_id`** (migration `20260608T120000`) — énumération KEYSET SUR
  `id` (PK) des lignes éligibles BAN Ameli, jumelle de `rpps_eligible_rows_after_id`. Prédicat
  Ameli (`geom_source='commune_centroid' AND adresse IS NOT NULL`, **sans** la branche RPPS
  `geom IS NULL`). `STABLE` + `SECURITY DEFINER` + `statement_timeout='55s'` + whitelist
  `annuaire_ameli | annuaire_ameli_staging`. Garde-fou `scripts/ingest/ameli-eligible-rows-after-id.test.ts`.
- **Drain BAN automatique post-ingestion (zéro-clic, RPPS + Ameli)** — les 2 workflows de backfill
  se déclenchent désormais AUSSI via `on: workflow_run` à la complétion RÉUSSIE du cron d'ingestion
  correspondant (`Ingest RPPS Annuaire Sante ANS` / `Ingest Annuaire Sante Ameli`), gardés au niveau
  job par `if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'`.
  `workflow_dispatch` conservé en bouton de secours + canari. Plus aucune intervention manuelle :
  chaque ingestion enchaîne le drain du résidu (idempotent — « nothing to do » si rien de neuf).
  `concurrency.group` partagé cron↔backfill préservé (jamais concurrent du swap). S'active au 1ᵉʳ
  cron post-merge (contrainte `workflow_run` = version du workflow sur la branche par défaut).

#### Changed

- **Le backfill Ameli énumère désormais par `id` (PK), plus par la clé d'adresse**
  (`scripts/ban-backfill.mjs` `SOURCES.ameli`). **Élimine la cause-racine** de la corvée manuelle
  hebdomadaire : l'énumération par clé (`ameli_distinct_eligible_keys`) exigeait l'index BAN
  `ameli_staging_ban_eligible_normkey*` sur la table live, ORPHÉLINÉ à chaque swap du cron Ameli
  (DROP des orphelins + recréation manuelle avant chaque drain). Le keyset `id` n'a besoin d'aucun
  index BAN (la PK est toujours présente). Prouvé prod : plan `Index Scan annuaire_ameli_pkey`,
  énumération 32 pages sans timeout, garde-fous `22023` sur whitelist + `p_limit`. Cadrage durable
  `docs/plans/automatisation-backfill-ban.{md,html}` (étapes 1 ET 2 livrées : bouton + pilote automatique).
- **Alerte `notify-pending-geocode` REFRAMÉE — informative, plus d'appel à une action manuelle**
  (`.github/actions/notify-pending-geocode/action.yml`). Le drain BAN étant désormais automatique
  (workflow_run), l'alerte « X adresses à géocoder » ne réclame plus `node scripts/ban-backfill.mjs`
  (consigne devenue FAUSSE) : email + issue cadrent le résidu comme « géocodé automatiquement au
  prochain drain BAN, aucune action requise », et invitent à vérifier les workflows « Backfill BAN »
  seulement si le compte ne baisse pas sur plusieurs cycles (signe d'un drain auto cassé). Le cas
  DÉGRADÉ (mesure RPC indisponible) reste une vraie anomalie actionnable. Commentaires périmés
  (« en attendant l'automatisation / backlog P1 ») nettoyés dans l'action ET `notify-pending-geocode.ts`.
  Garde-fou de contenu `notify-pending-geocode.test.ts` (le wording manuel ne peut pas réapparaître).
  Clôt l'issue récurrente #52.

## [0.26.3] — 2026-06-07 — NAF inexistant → -32602 propre + refonte landing + recompte sources (13)

### Fixed

- **`searchEntreprises` — code NAF bien formé mais INEXISTANT → `-32602` propre au lieu d'une
  erreur Sentry** (`src/sante/dinum.ts`, Sentry FRANCE-DATA-MCP-G). Un NAF bien formé mais hors
  nomenclature (ex. `71.12Z` : la division 7112 est éclatée en `71.12A`/`71.12B`, il n'y a pas de
  `…Z`) passait `normalizeNafCode` puis était rejeté par l'API DINUM en HTTP 400
  (« activite_principale non valide ») et remontait en `HttpError` capturée Sentry `error` — alors
  que c'est une faute d'**input caller**, pas une panne amont. Le chokepoint `searchEntreprises`
  (couvre `/search` ET `/near_point`) convertit désormais ce 400 ciblé (status 400 + `naf` truthy
  + body `activite_principale`) en `RangeError` → JSON-RPC `-32602` (que le LLM caller sait
  corriger) + `console.warn` grep-able. Discrimination ÉTROITE : tout autre 400 et les 5xx
  transitoires restent des `HttpError` capturées. Jumeau « existence-invalide » de
  FRANCE-DATA-MCP-A (« format-invalide », déjà rejeté pré-réseau par `normalizeNafCode`).

### Changed

> Bloc landing + recompte ci-dessous : cosmétique (`public/`) + métadonnées, **aucun impact sur le
> comportement du serveur MCP** (`api/` logique, `src/`, 36 tools, `vercel.json` inchangés).

- **Refonte de la page d'accueil** `public/index.html` : nouveau logo « Hexagone réseau »
  tricolore en SVG inline, polices 100 % système (zéro dépendance externe / CDN), JS vanilla
  (ombre de barre au scroll + bouton « Copier » l'URL MCP), responsive 720 px.
- **`site.webmanifest`** : `theme_color` `#142844` → `#13294b` (alignement marque).
- **Décompte des sources : 10 → 13.** Le « 10 » comptait les *organismes* (geo.api.gouv.fr
  regroupé sous DINUM, Melodi sous INSEE, apicarto/PLU sous IGN). Recompté au niveau des
  **jeux de données / API distincts réellement croisés** = 13 (INSEE SIRENE + IRIS + Melodi,
  geo.api.gouv.fr + Recherche Entreprises DINUM, IGN Géoplateforme + apicarto/GPU, FINESS,
  Ameli, RPPS/ANS, CNAM, DVF, Sit@del). Propagé : README FR/EN, `public/index.html`,
  `package.json`, `docs/PROJECT-STATE.html`, description GitHub. Surface fonctionnelle
  inchangée (36 tools) ; les entrées de version antérieures gardent leur décompte historique.

### Removed

- **`branding/icons/`** (6 anciennes explorations de logo : drapeau+caducée, hexagone+croix,
  lettermark « FD ») — non référencées dans le code, seule la mention historique de ce
  CHANGELOG est conservée.

### Notes

- **Nouveau jeu d'icônes tricolore** écrasé dans `public/` (mêmes noms → aucun lien à mettre
  à jour) : `favicon.ico`/`-16`/`-32`, `apple-touch-icon` (180²), `icon-192`/`-512` (PWA),
  `og-image` (1200×630). Le favicon en onglet ne change visuellement qu'après déploiement
  Vercel (+ purge éventuelle du cache navigateur, très tenace sur les favicons).

## [0.26.2] — 2026-06-07 — Commune résolue par frontières sur site isolé (immobilier + couverture santé)

Patch de robustesse partagé. Surface inchangée (10 référentiels / 36 tools).

### Added

- **`communeContainingPoint(lat,lon)`** (`src/territoire/communes.ts`) : résout la commune **contenant**
  un point par point-dans-polygone sur les frontières communales officielles (API Découpage administratif
  `geo.api.gouv.fr/communes?lat&lon`, frontières IGN AdminExpress). FALLBACK de `reverseGeocode`
  (territoire/geocode) qui, lui, cherche l'**adresse** la plus proche et renvoie `null` sur un point sans
  adresse à proximité (site industriel isolé / littoral). Les frontières pavent 100 % du territoire
  terrestre sans trou → seul un point réellement en mer / hors France renvoie `null`. Fail-safe par
  contrat (`null` + warn, jamais de throw). Type de retour `CommuneResolution` (contrat plus fort que
  `GeocodeResult` : champs requis non vides).

### Fixed

- **`dynamique_immobiliere` récupère les permis Sit@del sur un point sans adresse proche** (ex.
  Orano/La Hague). Avant (0.26.1) : commune introuvable par adresse → `permis` dégradé en
  `indisponible:commune_introuvable` (logements autorisés perdus) ALORS que la commune existe. Après :
  fallback `communeContainingPoint` quand le reverse d'adresse échoue → permis servis. Prouvé prod :
  La Hague (49.6546,−1.8214) → reverse adresse `[]` mais frontières → `50041` (861 lignes Sit@del).
  `src/immobilier/dynamique-immobiliere.ts`.
- **`finess_sirene_coverage_in_radius` ne plante plus sur un point isolé** (même angle mort, corrigé par
  le même helper). Avant : reverse d'adresse `null` → `deptFromCodeInsee("")` → `RangeError` (appel mort
  en standalone, ET dégradation de toute la section « référentiels » dans `panorama_implantation`). Après :
  fallback frontières → département dérivé. Le filet `RangeError` est conservé pour le vrai point en mer
  (reverse ET frontières vides). `src/sante/coverage.ts`.

### Notes

- **Fail-safe par contrat** : `communeContainingPoint` n'est appelé que sur un chemin déjà dégradé ;
  toute erreur réseau/HTTP/payload → `null` + `console.warn` (Sentry centralisé au handler), jamais de
  throw. Le throw de `reverseGeocode` (panne IGN réelle) continue de remonter (garde-fou test b4).
- **Garde-fou faux positif** : sur coordonnées hors-bornes, l'API ignore silencieusement le filtre géo
  et renvoie TOUTE la liste des communes — on n'exploite donc QUE `length === 1` (un point ∈ 1 commune),
  jamais `data[0]` (sinon "01001" Ain). Tests : `communes.test.ts` (5 cas) + `dynamique-immobiliere.test.ts`
  (b5 fallback nominal, b2 point en mer) + `coverage.test.ts` (fallback dept + filet RangeError).

### Tooling

- **`scripts/smoke-deploy.mjs`** : smoke post-deploy HTTP (node pur, exit 1 si gate rouge). Vérifie
  `/healthz` version, les permis La Hague (`couverture.permis === "ok"` + commune `50041` résolue par
  frontières), la couverture santé La Hague (200 sans `-32602`), et le garde-fou anti-régression « point
  en mer » (immo dégrade, santé `-32602`). **Gate sur `permis === "ok"`, JAMAIS sur `logements > 0`**
  (le compte peut valoir 0 légitimement — prouvé : Fleury-devant-Douaumont a `permis="ok"` + 0 logement —
  donc le compte voyage en INFO non gaté). Params santé `{lat, lon, radius_km, naf}` (signature boundary
  MCP), jamais `{center, radiusKm}` (signature lib interne → `-32602`). Usage : `node scripts/smoke-deploy.mjs`.

## [0.26.1] — 2026-06-06 — Immobilier : dégradation gracieuse point côtier + robustesse boundary

Patch de robustesse sur le domaine Immobilier. Surface inchangée (10 référentiels / 36 tools).

### Fixed

- **`dynamique_immobiliere` ne plante plus sur un point sans commune** (côtier/isolé — ex. site
  industriel en bord de mer). Le géocodage inverse ne sert QU'AUX permis Sit@del (maille commune) ;
  les zones AU (apicarto) et terrains (DVF) sont calculés **par rayon** et n'ont pas besoin de la
  commune. Avant : `RangeError` → tout l'appel échouait en JSON-RPC `-32602` (rapport d'implantation
  avec card + carte AU vides, prouvé prod). Après : `couverture.permis = "indisponible:commune_introuvable"`,
  `meta.code_commune`/`commune` → `null`, et zones AU + terrains restent servis ; `note.signal`
  recalculé sur les zones seules. La distinction est préservée : un **null** du reverse-geocode (hors
  couverture IGN, attendu) dégrade ; un **throw** (panne réseau IGN) remonte toujours en erreur
  (garde-fou test dédié). `src/immobilier/dynamique-immobiliere.ts`.

### Changed

- **Alias d'entrée tolérés sur `dynamique_immobiliere` + `cout_foncier`** : `latitude`→`lat`,
  `longitude`→`lon`, `rayon`/`rayonKm`→`rayon_km` (via `normalizeAliases` + constante partagée
  `IMMOBILIER_LATLON_ALIASES`, source unique anti-drift). Aligne ces 2 tools sur le reste de la
  surface MCP. `api/tools.ts`.
- **Description `cout_foncier` précisée** : le prix médian €/m² couvre le **résidentiel bâti
  (maisons + appartements uniquement, hors locaux commerciaux/professionnels)** — pour un local pro
  (labo, cabinet) c'est un proxy indicatif. Doc LLM-facing. `dynamique_immobiliere` documente la
  dégradation côtière.

### Quality

- Pipeline `/review-fix` complet (`/simplify` + `code-reviewer` + `silent-failure-hunter` +
  `type-design-analyzer`) : factorisation alias/`communeLabel`, garde-fou silent-failure (panne
  réseau IGN doit remonter), resserrement de type. **1689 tests** verts (tsc strict 2 configs +
  Biome clean).

## [0.26.0] — 2026-06-06 — Domaine Immobilier (intelligence pour rapports d'implantation)

Nouveau domaine **Immobilier** : 2 outils MCP exposés (34 → **36 tools**, 8 → **10 référentiels**).
Surface santé/territoire inchangée.

### Added

- **`dynamique_immobiliere(lat, lon, rayon_km)`** (`src/immobilier/dynamique-immobiliere.ts`) —
  composite à **2 registres distincts** : `note` (volume → scoring LLM : logements
  autorisés/commencés, zones AU ouvertes, `signal` `fort`/`modéré`/`faible`) + `info` (quartiers
  AU, prix €/m², ventes terrains → contexte). Orchestre 3 briques en parallèle ; `geojson` =
  polygones des zones AU. Ancrage = géocodage inverse obligatoire. Dégradation par section
  (`couverture.<section>` = `ok | indisponible:<raison>`), jamais de throw global.
- **`cout_foncier(lat, lon, rayon_km)`** (`src/immobilier/cout-foncier.ts`) — prix médian €/m²
  DVF (P25/P75, `n_ventes`, période) — info seule, hors score.
- **3 sources immobilières** : ventes foncières **DVF / DGFiP** (cache paresseux Postgres/PostGIS),
  permis de construire **Sit@del via API DiDo / SDES** (live par commune), zones AU du **PLU via
  apicarto / IGN** (live). `getZonesAU` étendu avec `radiusKm` (bbox Polygon).
- **2 migrations** : `dvf_mutations` (`geom` GENERATED STORED) + `dvf_commune_cache` + RPC
  `dvf_in_radius` (`ST_DWithin(::geography)`, mètres) ; addendum RLS.

### Infra & doctrine

- **Cache paresseux DVF** rempli au serve-time selon la doctrine du projet **anon lit /
  service_role écrit** : policy SELECT anon sur `dvf_mutations`, écritures via
  `getUntypedServiceClient` (jamais d'écriture exposée au rôle public). 1ʳᵉ utilisation
  serve-time de la clé service (ajoutée à l'env Vercel Production + Preview).
- **Dédoublonnage PK des mutations DVF** avant upsert : le CSV geo-dvf partage la clé primaire
  composite sur plusieurs lots d'une même vente → corrige le rejet `ON CONFLICT` (SQLSTATE
  21000). Source unique `DVF_PK_COLS` pilotant clé de dédup **et** cible `onConflict`.

### Quality

- **1685 tests** verts (tsc strict 2 configs + Biome clean). Pipeline `/review-fix` complet
  (simplify + code-reviewer + silent-failure-hunter + type-design-analyzer) → PASS.
- Prouvé en prod : `cout_foncier` Cherbourg **2411 €/m²** (234 ventes), La Hague **2200 €/m²**.

---

## [0.25.1] — 2026-06-06 (Code NAF invalide → `-32602` propre au lieu d'un 400 Sentry)

### Fixed

- **Code NAF invalide → `-32602` propre au lieu d'un 400 Sentry (issue FRANCE-DATA-MCP-A)** —
  `searchEntreprises` (tools `entreprises_in_radius` / `finess_sirene_coverage_in_radius`)
  laissait filer un code NAF qui n'est pas une sous-classe (division `62`, code tronqué `8690`)
  jusqu'à l'API DINUM `/near_point`, qui le rejette en HTTP 400 → remonté en Sentry `error`
  (faute caller déguisée en panne serveur). `normalizeNafCode` (`src/sante/dinum.ts`) **throw
  désormais un `RangeError`** au lieu de `return naf` sur format inconnu → mappé JSON-RPC
  `-32602` (`bad_request`, level `warn`, **sans** `captureMcpError`) au boundary `api/mcp.ts`,
  avec un message actionnable pour le LLM appelant (« sous-classe NAF complète à 5 caractères,
  ex. `62.01Z` ou `8690B` »). Behavior-preserving sur tous les codes valides DINUM (tous au
  format `\d{2}\.\d{2}[A-Z]` après normalisation). Garde-fous : 3 tests `dinum.test.ts` (rejet
  `62` sans appel réseau = reproduction Sentry, rejet `8690`, acceptation `62.01Z`).

## [0.25.0] — 2026-06-05 (Incident cron RPPS : bombe OID matview + automatisation du drain BAN)

Le cron RPPS du 5 juin (run #27003446829) a réussi son swap mais terminé en `partial`,
et l'alerte mail « adresses à géocoder INDISPONIBLE » s'est déclenchée. Diagnostic : **deux
régressions silencieuses distinctes** + un dead-end d'automatisation. Cette version les corrige
et **automatise le re-géocodage BAN RPPS** via un bouton GitHub. Surface MCP inchangée
(8 sources / 34 tools).

### Fixed

- **Bombe OID `finess_hosted_activities` (P1, prouvé prod, sévérité haute)** — la RPC de
  rebuild post-swap `ingest_rebuild_finess_hosted_activities` était la **seule** des 3 RPC de
  rebuild en `SECURITY INVOKER` (ses jumelles RPPS/Ameli sont `DEFINER`). Appelée comme
  `service_role`, son `CREATE MATERIALIZED VIEW` échouait en `42501 permission denied for
  schema public` → rollback → la matview restait collée à l'OID de l'**ancienne** table
  (`rpps_previous`) = données `activite_hebergee` périmées + destruction programmée au prochain
  swap (`DROP CASCADE`). Fix : `SECURITY DEFINER` + `SET search_path` + lockdown (migration
  `fix_hosted_rebuild_security_definer`), matview reconstruite et re-pointée sur `rpps`. Garde-fou
  de parité sécurité des 3 RPC de rebuild.
- **Mesure du delta BAN (P2)** — `rpps_measure_ban_to_geocode` tournait pré-swap sur
  `rpps_staging` (~1,29 M lignes éligibles) → 57014 systématique au 1er run réel →
  `ban_to_geocode_distinct=NULL` → alerte dégradée à chaque cron. Déplacée **post-swap sur
  `rpps`** (résidu = vraie file Phase 2, <1 s). Commentaires de colonnes `ingest_log` réalignés.

### Added

- **Bouton GitHub « Backfill BAN RPPS » (`workflow_dispatch`)** — automatise le drain BAN
  RPPS (géocode le résidu d'adresses éligibles non cachées → remplit `geocoded_addresses` ;
  les coords sont posées dans `rpps` au prochain cron via `ban_join`). Reste déclenché à la
  main (1 clic, canari `max` puis complet), secrets gérés par la CI, `concurrency: ingest-rpps`
  (jamais concurrent du swap). Exit non-zéro si drain incomplet (backlog `--max` = 2,
  `apiFailures` = 3) → pas de « vert mensonger ».
- **RPC `rpps_eligible_rows_after_id`** — énumération **keyset sur `id` (PK)** des lignes
  éligibles BAN, **sans index BAN sur la table live** (~4,4 s / 5000 lignes, coût constant
  prouvé prod). Résout deux dead-ends : (a) keyset sur la clé exige un index BAN absent sur
  `rpps` live et inconstruisible via RPC (cap passerelle PostgREST 60 s) ; (b) passe unique =
  ~147k évals de la clé Unicode (~880 µs) en 1 requête > 55 s. Garde-fou de parité dédié.

### Changed

- **`ban-backfill.mjs` — curseur d'énumération générique** (`cursorParam`/`cursorField`/
  `cursorInit` par source) : RPPS passe au keyset-`id` robuste ; Ameli garde le keyset-clé.
  Descripteur `SOURCES` exporté (source de vérité unique partagée avec les tests) + garde
  structurelle fail-loud. Clés d'adresse vides/nulles désormais SKIPPÉES + signalées (anti
  drain partiel silencieux).

## [0.24.0] — 2026-06-01 (Géocodage Ameli : backfill BAN + correctif du levier de précision)

Donne aux adresses **propres à l'annuaire Ameli** (sans professionnel RPPS partagé, donc
sans chemin de géocodage jusqu'ici) un accès au cache BAN partagé, et corrige le **vrai
bloqueur de précision** du géocodage. Résultat prouvé prod : l'acceptation BAN des adresses
Ameli passe de **0,37 % à 67 %** ; le cache `geocoded_addresses` gagne ~40 700 coordonnées
précises (62 % de l'éligible). Elles sont posées sur la table servie au prochain cron Ameli
via `ban_join` — aucun changement de la surface MCP (8 sources / 34 tools inchangés).

### Added

- **`scripts/ban-backfill.mjs --source ameli`** — drainage BAN des adresses Ameli restées
  au centroïde commune. Migration `ameli_ban_backfill` : 3 fonctions SQL jumelles strictes
  du dispositif RPPS (`ameli_distinct_eligible_keys` énumération skip-scan O(clés),
  `ameli_count_ban_eligible_rows` backstop S-1, `ingest_build_ameli_staging_ban_indexes`),
  prédicat d'éligibilité Ameli dédié, clé d'adresse byte-identique au `ban_join` (parité
  prouvée). Cache-only, idempotent, fail-loud. (#35)

### Fixed

- **Géocodage BAN — troncature du nom de structure** (levier dominant) : les adresses Ameli
  suffixées d'un nom de structure après une virgule (`116 RUE JEAN MERMOZ, CLINIQUE JUGE
  SELARL`) faisaient échouer BAN (NONE / score sous le seuil). `normalizeAddressForBan`
  tronque à la ligne de voie — **requête BAN uniquement, jamais la clé de cache** ; le
  `code_insee` voyage en `citycode` (commune épinglée). Garde-fou anti-faux-positif : la
  troncature n'opère que si la ligne commence par un n° de voie (sinon ordre
  structure-en-tête `CLINIQUE X, 5 RUE Y` → POI faux). (#38)
- **Géocodage BAN — zéros de tête** : `0002 BD MARIN` → `2 BD MARIN` (rejeté par BAN sinon),
  avec garde-fous (séparateur obligatoire, repli sur l'original si aucun token de voie). (#36)

### Docs

- `docs/plans/ameli-ban-backfill.md` — cadrage, résolution prod, runbook OPS (dont la
  recréation des index de backfill sur la table live avant chaque drainage manuel, tant que
  le câblage cron de durabilité inter-swap n'est pas livré). (#39)

## [0.23.2] — 2026-05-31 (Doc-only : synchronisation des sources publiques — Centres de Santé CNAM + INSEE IRIS)

Release **documentaire uniquement** (aucun changement de code, aucune migration). Met
la documentation publique en cohérence avec le périmètre réel depuis l'ajout des
**Centres de Santé (CNAM)** et de la **démographie infracommunale INSEE IRIS** : la doc
annonçait encore « 6 sources / 32 tools » alors que le serveur expose **8 sources et
34 tools** en production.

### Changed

- **README.md + README.en.md** : périmètre « 6 → 8 sources publiques croisées » (ajout
  Centres de Santé CNAM ~3 K + Démographie infracommunale INSEE IRIS ~48,6 K quartiers).
  Décompte d'outils « 32 → 34 ». Nouvelle section **🩺 Centres de Santé — CNAM (2)**
  (`centres_sante_in_radius`, `centres_sante_by_finess`). Section agrégateurs élargie à
  **4 tools** (ajout `inspect_site`, `panorama_implantation_complet`, `enrichir_concurrents`).
  Croisement multi-source « 6 → 7 » (ajout `compare_adresse_cnam_vs_finess`).
- **server.json** : description du registry MCP enrichie (santé, centres de santé CNAM,
  démographie IRIS, entreprises, géocodage explicités).
- **package.json** : description « 6 → 8 référentiels » + nouveaux keywords (`cnam`,
  `centres-sante`, `iris`, `demographie`, `population`).

### Release

- Doc-only : bump des 3 sources de version (`package.json`, `server.json`,
  `src/core/version.ts`) 0.23.1 → **0.23.2** pour propager les descriptions enrichies
  vers npm + registry MCP (ces canaux affichent la description figée au dernier publish ;
  GitHub se met à jour au push). Smithery et les agrégateurs (Glama, mcp.so, PulseMCP)
  re-synchronisent ensuite seuls depuis npm/registry.
- **Fix process registry** : `server.json.description` raccourcie à ≤ 100 caractères
  (limite DURE du schéma registry MCP — `mcp-publisher` rejette en `422 expected length
  <= 100`). La 1re tentative de publish avec la description enrichie ~230 car. passait sur
  npm (pas de limite) mais bloquait le registry. Règle gravée dans `CLAUDE.md` (Release
  process, étape 2). Le détail long vit dans `package.json` + README.



Corrige des **faux négatifs `verdict_site: "ferme"`** de `verifier_site_actif` (et
des 3 autres consommateurs du resolver SIRET) sur des sites **repris** (M&A) dont
le repreneur actif est co-localisé **juste au-dessus de 50 m** du FINESS. Demande
GEO Intel, 2 cas prouvés prod 2026-05-29. Code TypeScript pur — **pas de migration**.

### Fixed

- **`COLOCATION_RADIUS_M` 50 → 100 m** (`src/sante/siret-resolver.ts`). Le géocodage
  DREES (Lambert93, grossier) décale le point FINESS de plusieurs dizaines de mètres
  du point BAN de l'adresse réelle — décalage **partagé par tous les SIRET de cette
  adresse**. Deux repreneurs réels ressortaient à la distance IDENTIQUE de leur ancien
  exploitant fermé mais au-dessus de 50 m : **Cerballiance Paris & IDF Est** (FINESS
  930023627, Aulnay, repreneur SIRET 32838652900312 à **52,1 m**) et **EYLAU Unilabs**
  (FINESS 920028354, Courbevoie, SIRET 78465202600336 à **96,6 m**, pire cas — le name
  filter tuait en plus le repreneur car le libellé FINESS dit encore « Parc Monceau »).
  Les deux ressortent désormais `actif` + `succession.detected: true`.
- **Garde-fou faux positif inverse au rayon élargi** : nouvelle constante
  `COLOCATION_SAME_SITE_TOLERANCE_M` (30 m) + bande « même site » dans
  `disambiguateFallbackCandidates`. Parmi les candidats co-localisés (≤ 100 m), seuls
  ceux à `≤ min(distance) + 30 m` sont éligibles au `best_match`. Un voisin actif d'une
  AUTRE adresse (numéro de voie distinct), ramené dans le rayon mais plus loin qu'un
  prédécesseur fermé co-localisé, **ne bascule pas** le verdict en `actif` — un site
  réellement fermé reste `ferme`.

### Tests

- 3 tests de régression (`cross-source.test.ts`) : Cerballiance 52,1 m (Mécanisme A /
  RPPS), EYLAU 96,6 m (Mécanisme B / RPPS vide, `by_active_succession`), garde-fou
  bande même-site (prédécesseur fermé 30 m + voisin actif 80 m → reste `ferme`). Le
  garde-fou faux positif inverse historique (voisin ~110 m) reste vert.

### Release

- Réconciliation des sources de version : `package.json` (0.23.0 jamais publié npm/MCP
  ni tagué) + `server.json` + `src/core/version.ts` (restés à 0.22.0) alignés à
  **0.23.1**. npm/registry MCP passent donc de 0.22.0 → 0.23.1 ; 0.23.0 (panoramas
  composites, déjà déployé Vercel) reste un jalon interne non publié — son contenu est
  inclus dans l'artefact 0.23.1.

## [0.23.0] — 2026-05-28 (Panoramas composites — étude d'implantation en 1 appel, 32 → 34)

Ajoute **2 outils composites** taillés pour l'étude d'implantation d'un labo par
GEO Intel. Objectif : collapser une étude qui enchaînait ~15 appels MCP **en
série** via le connecteur Anthropic (~5 s d'overhead chacun → timeout 300 s) à
**~2 appels**. La composition se fait **côté serveur** (sous-requêtes parallèles
en direct sur la base, sans connecteur) — c'est le seul levier qui supprime le
bottleneck. Release **additive** : aucun outil supprimé ni renommé, zéro breaking.

### Added

- **Tool `panorama_implantation_complet(adresse | point, rayon_km=5)`** (33e tool) —
  géocode la cible puis agrège **en parallèle** 7 sections hétérogènes :
  `territoire` (densités PS commune vs national, réutilise `panorama_sante_territoire`),
  `demande` (profil démo du **bassin**/rayon, réutilise `profil_iris`),
  `concurrents` (labos FINESS), `pourvoyeurs` (MCO/EHPAD/SSR/dialyse),
  `prescripteurs` (médecins RPPS + IDEL Ameli), `cds`, `referentiels` (couverture
  FINESS↔SIRENE). Renvoie des **résumés** (count/top-N), jamais de listes brutes.
- **Tool `enrichir_concurrents(finess[], max=3)`** (34e tool) — enquête le top 3
  concurrents : statut + équipe + historique (`inspect_site`), signal M&A
  (`compare_raison_sociale_finess_vs_rpps`), groupe parent (`entreprise_by_siren`).
  Cap dur `max=3` (`inspect_site` ~7 K tokens/appel).

### Doctrine de dégradation (divergence assumée vs `panorama_sante_territoire`)

- **Échec d'ancrage** (géocodage KO / `confidence_low` / code INSEE indérivable)
  → **rejet total** `-32602` : rien n'est calculable sans le point.
- **Échec d'une section** → drapeau `couverture` (`"ok"` | `"partiel:<raison>"` |
  `"indisponible:<raison>"`) + `console.warn` structuré, **le reste est renvoyé**.
  Jamais silencieux : le LLM voit le trou et le comble via l'outil unitaire.
  (Justifié : 7 sections hétérogènes sur 5 sources ≠ 4 densités homogènes du
  petit panorama qui, lui, rejette tout.)

### Pièges internalisés (le LLM n'a plus à y penser)

- **PLM** (Paris/Lyon/Marseille) : `panorama_sante_territoire` étant commune-only
  (rejette les codes PLM), la section `territoire` est flaggée `indisponible`
  (`meta.plm_mode=true`) avec repli explicite vers `densite_sante` au département ;
  les 6 autres sections (radius/bassin) restent servies sur le point.
- **`geo_precision`** : `prescripteurs` expose `precis_count` (PS à l'adresse, pas
  au centroïde commune) ; `cds` sans distance individuelle (centroïde commune).
- **Troncature** : `count` cappé à la borne de requête → drapeau `couverture`
  `partiel:tronqué` (le `count` est un plancher, pas le total) + champ `truncated`.
- **Géocodage `match_partial`** : exposé dans `meta.geocode` (l'IGN a pu renvoyer
  une adresse divergente) — non bloquant, le caller relativise l'ancrage.
- **Ameli ≠ ANS/RPPS** : nomenclatures cloisonnées dans le code (IDEL=Ameli `24`,
  médecins=RPPS `10`), jamais croisées.
- **Couverture FILOSOFI** : `demande` flaggée `partiel:revenu_pct_population=…`
  quand le revenu ne couvre pas 100 % du bassin.

### Notes

- **Aucune migration DB** : réutilise les tables existantes + IRIS (0.22).
  Modules `src/sante/panorama-implantation.ts` + `src/sante/enrichir-concurrents.ts`.
- Tests : suite complète verte (TDD — ancrage rejet-total, dégradation par
  section, parallélisme `Promise.all`, PLM, cap `enrichir`, intégration MCP).
- Sources : IGN (géocodage), FINESS DREES, RPPS/ANS, Ameli/CNAM, INSEE/FILOSOFI,
  SIRENE/DINUM.

## [0.22.0] — 2026-05-28 (IRIS infracommunal — démographie au quartier, 31 → 32)

Ajoute la maille **IRIS** (Îlots Regroupés pour l'Information Statistique, le
maillage INSEE le plus fin : ~48,6K zones dont ~16K quartiers urbains + ~33K
communes non-irisées). Donne la **DEMANDE** (âge, CSP, familles, revenu) au grain
quartier, à croiser avec l'OFFRE de soins déjà en base pour l'aide à l'implantation.
Première donnée **géométrique** du projet (polygones, jusqu'ici points uniquement).
Métropole d'abord (FXX) ; DOM en fast-follow (flaggés `null`, jamais 0 silencieux).

### Added

- **Tool `profil_iris(point | code_iris, rayon_km?)`** (32e tool) — profil démo
  d'un îlot (sans rayon) ou d'un bassin (avec rayon). Contrat consommé par GEO
  Intel. 3 règles d'agrégation load-bearing : **R1** revenu = moyenne pondérée
  population des médianes d'îlots couverts FILOSOFI (PROXY, jamais médiane vraie)
  + `couverture` ; **R2** inclusion par centroïde dans le rayon ; **R3** parts
  âge/CSP sur comptes bruts Σ/Σ.
- **`population(code)` granularité IRIS** : un code 9 caractères → population du
  quartier au RP 2022 (DB ; Melodi ne sert pas l'IRIS).
- **`panorama_sante_territoire` bloc `demande`** : profil démo de la commune
  agrégé depuis ses IRIS (couche secondaire, dégrade en `null` sans casser le
  panorama principal).
- **Ingestion annuelle unifiée** (`scripts/ingest/iris.ts`, workflow
  `ingest-iris.yml`) : contours IGN CONTOURS-IRIS 2024 (.7z GeoPackage
  Lambert-93 → ogr2ogr reproj WGS84) + RP 2022 (âge/CSP/familles) + FILOSOFI
  2021 (revenu), checksum combiné, 4 swaps atomiques indépendants. Dépendances
  système gdal-bin + p7zip.
- Tables `iris` (geom MultiPolygon + geog/centroid_geog STORED + GiST) +
  `iris_population` / `iris_familles` / `iris_revenu` + vue `iris_full` + RPCs
  spatiales (point-in-polygon, rayon par centroïde, lookup commune).
- `data_freshness` étend la source `iris` (cadence annuelle).

### Fixed

- Régression prod corrigée au passage : le canary RPPS était mort en silence
  depuis ~2026-05-15 (un `CREATE OR REPLACE` de la migration canary CDS avait
  écrasé la branche `rpps`). Restauré + branche `iris` ajoutée.

### Notes techniques

- FILOSOFI = couverture partielle (communes ≥5000 hab) → ~32 % des IRIS, **LEFT
  JOIN** obligatoire, couverture exposée (doctrine non-silencieuse).
- Données INSEE IRIS = estimations **décimales** pondérées (population arrondie
  en sortie ; séparateur décimal virgule géré pour FILOSOFI).
- Vue `iris_full` = vue SIMPLE (pas matview → pas de bombe OID), `security_invoker`.

## [0.21.0] — 2026-05-28 (rationalisation des tools — 3 fusions, 35 → 31)

### ⚠️ BREAKING — 5 tools supprimés, remplacés par 3 tools paramétrés

Trop de tools dégrade la sélection du bon outil par le LLM (collision de ranking
du `tool_search`, prouvée en V0.20.2 sur `lister_specialites_ameli`). Avant
d'ajouter l'IRIS (0.22.0), on consolide. La branche 0.x autorise les breaking
changes mineurs documentés. **Pas d'alias de compat** : les anciens noms
renvoient désormais « tool not found ». Couche lib (`src/`) inchangée — refactor
localisé aux définitions de tools + boundary.

Table de migration (à répercuter côté consommateurs, ex. GEO Intel) :

| Ancien appel | Nouveau appel |
|---|---|
| `lister_specialites_ameli({limit})` | `lister_nomenclature({referentiel:"ameli_specialites", limit})` |
| `lister_types_ps_ameli({include_specialites})` | `lister_nomenclature({referentiel:"ameli_types_ps", include_specialites})` |
| `lister_specialites_medicales({profession_code})` | `lister_nomenclature({referentiel:"rpps_savoir_faire", profession_code})` |
| `population_par_commune({code})` | `population({code})` (granularité auto-détectée) |
| `population_par_departement({code})` | `population({code})` |
| `densite_professionnels_sante({code_dept, savoir_faire_code})` | `densite_sante({cible:"professionnels", code_dept, savoir_faire_code})` |
| `densite_etablissements_sante({code_dept, famille})` | `densite_sante({cible:"etablissements", code_dept, famille})` |

### Changed — les 3 fusions

- **`lister_nomenclature(referentiel)`** remplace les 3 tools de découverte
  (`ameli_specialites` / `ameli_types_ps` / `rpps_savoir_faire`). Élimine
  **structurellement** la collision de ranking (plus de jumeaux).
- **`population(code)`** remplace les 2 tools population — granularité
  auto-détectée par la longueur du `code` (5 = commune, 2-3 = département ;
  prépare la granularité IRIS 9 car. en 0.22.0).
- **`densite_sante(cible)`** remplace les 2 tools densité (`professionnels` /
  `etablissements`). Validation croisée : un filtre du mauvais référentiel
  (`famille` avec cible=professionnels, ou `profession_code`/`savoir_faire_code`/
  `mode_exercice_codes` avec cible=etablissements) → `RangeError` explicite
  (doctrine anti-échec-silencieux, plutôt qu'un filtre vide trompeur).

**Net : 35 → 31 tools.** Famille `*_in_radius` (6 tools) volontairement NON
fusionnée (filtres/sorties hétérogènes → un méga-tool conditionnel perdrait en
lisibilité LLM). Nouveau validateur boundary partagé `requireEnumParam`
(`api/_lib/args.ts`) pour les paramètres discriminants `referentiel` / `cible`.

Cadrage : `docs/plans/rationalisation-tools-mcp.{md,html}`. Phase A d'un chantier
en 2 temps (Phase B = IRIS infracommunal, 0.22.0).

## [0.20.2] — 2026-05-28 (anti-confusion nomenclatures spécialité)

### Changed — différenciation des descriptions de tools jumeaux (anti-collision tool_search)

`lister_specialites_ameli` et `lister_specialites_medicales` (ANS) partageaient
~90 % de leurs tokens distinctifs → le `tool_search` d'un client MCP pouvait
surclasser le jumeau ANS sur une requête « codes spécialité Ameli » et ne jamais
rendre la version Ameli (faux positif « outil absent » remonté par claude.ai —
réfuté par la prod : l'outil est enregistré, indexé et fonctionnel).

- Front-load des tokens distinctifs (`Ameli (libéraux conventionnés — Assurance
  Maladie / CNAM)`) en tête de `lister_specialites_ameli`.
- Cross-pointeurs réciproques explicites entre les deux tools (`api/tools.ts`).
- Garde-fou test `tools.test.ts` (divergence 1er token + cross-pointeurs).

### Added — garde-fous de nomenclature « code spécialité » (ferme un échec silencieux)

Un `specialite_code` inexistant — ou un code ANS homographe (`savoir_faire_code`
type `SM04`) passé par erreur à un paramètre spécialité — renvoyait 0 résultat
INDISTINGUABLE d'un vrai zéro légitime (pas de validation au boundary, ≠ le côté
ANS déjà gardé par `assertKnownRppsCodes`, dette #1). Fermé pour les callers
programmatiques npm, pas seulement le LLM (que la signalétique des descriptions
protège déjà).

- Nouveau module `src/sante/specialite-nomenclature-guard.ts` (helper partagé
  `findUnknownSpecialiteCodes` + `assertKnownAmeliSpecialiteCodes` +
  `assertKnownCdsSpecialiteCodes`). `RangeError` → JSON-RPC `-32602` ;
  message Niveau 2 (« tu confonds » + tool de découverte). No-op zéro-I/O si
  aucun code fourni.
- 2 RPC (migrations `20260528T150000` Ameli + `20260528T160000` CDS), validant
  chacune contre **sa** source NON filtrée (matview `ameli_nomenclature_stats`
  pour Ameli ; table `centres_sante` pour le CDS — **16 codes Annexe A CDS sont
  absents de la matview Ameli**, prouvé prod, donc validation contre la source
  CDS obligatoire sinon 16 faux positifs = re-régression dette #1). Garde
  source-vide → 0 inconnu (anti faux positif).
- Câblé dans `getAmeliInRadius` / `getAmeliBySpecialiteDept` (`specialite_code(s)`
  Ameli) + `getCdsInRadius` (`specialite_codes` Annexe A CNAM). Distinction nette
  vrai-zéro (pas d'erreur) / code-inconnu (`RangeError`) / erreur-RPC (`Error`),
  testée live en prod (`03` valide → ∅, `SM04` → rejeté, code CDS hors-Ameli → valide).

## [0.20.1] — 2026-05-28 (fix cold-start 57014 timeouts)

### Fixed — élimination des 21 timeouts 57014 cold-start observés sur 14j

Diagnostic prod confirmé via le triptyque `pg_roles` + `pg_stat_user_tables`
+ `ingest_log` (cf. mémoire `prove-rootcause-by-prod`) :
- `authenticator` (rôle PostgREST) a `statement_timeout=8s + lock_timeout=8s`.
- 8 RPCs lookup n'avaient AUCUN override → héritaient du 8s.
- Cause prouvée : cold buffers / cold pool après inactivité (pas d'embouteillage
  cron — aucun cron actif dans les 6h précédant les timeouts du 2026-05-27 21:06).

Baseline Sentry 14j : **21 events 57014** sur 8 RPCs (finess_by_num_finess,
finess_by_categorie, ameli_by_specialite_dept, ameli_lister_specialites,
rpps_in_radius, lister_savoir_faire_rpps + indirectement count_rpps×5,
count_rpps_by_commune×1, rpps_search_by_name×1 — ces 3 dernières déjà tunées,
non touchées par cette PR).

### Added — migration `extend_statement_timeout_lookups` (15s sur 8 RPCs)

`supabase/migrations/20260528T130000_extend_statement_timeout_lookups.sql`
applique `ALTER FUNCTION ... SET statement_timeout = '15s'` sur 8 RPCs.

- **Pourquoi 15s** : 2× le budget authenticator (8s) → ~3-5s de marge au-dessus
  du cold-start P99 mesuré (~5s). Reste court vs un défaut généreux 30s qui
  masquerait les vraies requêtes pathologiques.
- **Idempotence** : `ALTER FUNCTION SET` n'écrit que la clause de config, pas
  le corps. Zéro risque de re-régresser un patron matview OID rebuild ou un
  GiST partiel découplé (cf. gotchas CLAUDE.md).
- **NON touchées** (tuning intentionnel court, kept-warm garde leurs buffers
  chauds) : `count_rpps` (2s), `count_rpps_by_commune` (5s), `rpps_search_by_name` (10s).

### Added — cron `keep-warm.yml` toutes les 10 min

`.github/workflows/keep-warm.yml` (curl-only, pas de pnpm install) maintient
les buffers Postgres chauds et le lambda Vercel warm :

- `*/10 * * * *` — coverage 24/7, sweet spot vs buffer cache (~minutes) et
  cold lambda restart (~5min).
- 5 steps : `/healthz` + 4 RPCs critiques (`data_freshness`, `verifier_site_actif`
  PK FINESS, `etablissements_finess_by_categorie` index scan, `densite_professionnels_sante`
  count_rpps_by_commune RPPS path).
- Aucun secret nécessaire (URL publique, rate-limit IP Upstash côté boundary).
- `cancel-in-progress: true` — un run en retard est sauté, pas accumulé.
- Repo public = runs GH Actions illimités gratuits.

### Methodology — re-mesurer post-deploy

Baseline pre-deploy (cette PR) : **21 events 57014 / 14j** (= 14 events sur
les 8 RPCs migrées + 7 events sur les 3 RPCs déjà tunées non touchées :
count_rpps×5, count_rpps_by_commune×1, rpps_search_by_name×1).

Requête Sentry exacte pour la re-mesure post-deploy (à figer sinon on
compte « à l'œil » dans 14 jours et on risque de manquer des variantes) :
```
project:france-data-mcp 57014
```
Filtres `is:unresolved` / `is:resolved` selon ce qu'on cherche.

Cible post-deploy : **0 events / 14j** (compter 14 jours après merge).
Si > 5 events persistent → cause B (pool saturation) pas A (cold-start),
investiguer la concurrence Vercel lambda × pool PostgREST × cron load.

### Added — garde-fou anti-régression silencieuse `lookup-statement-timeout.test.ts`

`scripts/ingest/lookup-statement-timeout.test.ts` (~150 lignes, parité
structurelle du test `enrichment-statement-timeout.test.ts` qui couvre la
même classe de bug côté pipelines d'ingestion).

**Pourquoi** : `ALTER FUNCTION ... SET statement_timeout` écrit le proconfig
au catalogue mais n'est PAS porté par les défs canoniques `CREATE OR REPLACE
FUNCTION` dans les migrations source. Si une future migration recrée une
des 8 RPCs (ajout d'une colonne au SELECT, fix d'un cast) sans re-déclarer
le `SET statement_timeout` dans son header, **Postgres écrase silencieusement
le proconfig à NULL** → retombée sur le 8s authenticator → les 21 timeouts/14j
reviennent sans alerte avant les events Sentry. Même classe SILENCIEUSE que
les gotchas CLAUDE.md « matview OID rebuild » et « GiST partiel découplé ».

**Invariant** : pour chacune des 8 RPCs, la DERNIÈRE déclaration (CREATE OR
REPLACE OU ALTER FUNCTION, ordre = tri nom de fichier) porte un
`SET statement_timeout` dans `[15s, 55s]`. Fail CI rouge avant merge si
régression.

## [0.20.0] — 2026-05-23 (`densite_etablissements_sante` au niveau commune)

### Added — extension du 4ème et dernier tool santé "scope commune"

Suite à la V0.19 (`nom_commune` resolver sur 3 tools), V0.20 boucle la
parité scope commune en étendant `densite_etablissements_sante` qui ne
savait calculer qu'au niveau département.

- **`densite_etablissements_sante`** accepte désormais :
  - `code_dept` (rétro-compat — scope département entier, comme avant)
  - `code_insee` (V0.20 — scope commune, jumeau densite_professionnels V0.9)
  - `nom_commune` (V0.20 — alternative résolue via geo.api.gouv.fr, V0.19 pattern)

- **Sémantique conditionnelle de `code_dept`** (jumeau densite_professionnels) :
  - `code_dept` seul = scope département entier (comportement V0.19)
  - `code_dept` + `nom_commune` = hint resolver pour désambiguer les
    homonymes (ex Saint-Martin + dept 65) ; calcul reste sur la commune résolue
  - Documenté explicitement dans la `description` MCP (LLM-facing)

- **Champ `niveau: "departement" | "commune"`** ajouté à
  `DensiteEtablissementsResult` pour cohérence avec `DensiteResult`
  (densite_professionnels V0.9). Aide le LLM caller à interpréter le ratio
  (densité ville entière vs commune isolée).

### Added — architecture interne

- **Nouvelle RPC SQL** `count_finess_by_commune(p_code_insee CHAR(5),
  p_categorie_codes TEXT[]) → BIGINT` (`20260523T144500_rpc_count_finess_by_commune.sql`).
  Pattern miroir 100% de `count_rpps_by_commune` V0.9 :
  - Validation regex `code_insee` (métropole + Corse 2A/2B + DOM)
  - `EXECUTE format` custom plan (literal interpolation, V0.5.4 pattern)
  - Garde-fou table vide `ERRCODE P0002` (refuse 0 silent post-swap cassé)
  - `statement_timeout='5s'`
  - Index composite `finess_insee_categorie_idx (code_insee, categorie_code)`
    DÉJÀ présent (migration 20260508000019, mirroré staging via 20260508000021).
    Plan attendu : index scan composite <5 ms même sur communes denses.

- **Nouvelle fonction lib** `countFinessByCommune(input)` dans
  `src/sante/finess-db.ts` — jumeau `countRppsByCommune` V0.9 (sans les
  filtres profession/savoir_faire — FINESS = juste catégorie).

- **Refactor `resolveZone` + `assertNotPlmCommune` paramétrés** dans
  `src/sante/densite.ts` : 1 source de vérité wording RPPS↔FINESS via param
  `toolName`. PLM rejette désormais avec mention explicite FINESS + RPPS
  ("Les établissements FINESS (resp. praticiens RPPS) sont rattachés…").

### Changed — non-breaking

- **`DensiteEtablissementsSanteInput.departement: string` → `departement?: string`**
  (+ ajout `codeInsee?: string`). La validation passe par `resolveZone` côté
  lib + `applyCommuneResolver({acceptsDepartementAsScope:true, requireScope:false})`
  côté boundary, avec `requireOneOf` 3 alternatives pour wording d'erreur
  cohérent. Aucun caller existant cassé (rétrocompat `code_dept` seul).

- **`densite_etablissements_sante.required: ["code_dept", "famille"]` →
  `["famille"]`**. La validation `code_dept`/`code_insee`/`nom_commune` est
  déplacée au handler. Caller passant `{famille: "labo"}` seul reçoit
  désormais `Attendu: "code_dept" ou "code_insee" ou "nom_commune"` au lieu
  de l'erreur JSON Schema. Sémantique fonctionnelle identique (HTTP 200 +
  JSON-RPC -32602 dans les 2 cas).

### Fixed — anticipation du piège C1 V0.19

`activite_hebergee` calculée côté handler utilise désormais
`resolved.departement` / `resolved.codeInsee` (PAS les variables brutes).
Sans ça, un caller `nom_commune` ferait throw `getHostedActivitiesInZone`
("departement OR codeInsee requis"), capturé silencieusement par
`safeHostedFetch` → champ `activite_hebergee` absent avec faux warn
matview désynchronisée. Test garde-fou `tools-v020.test.ts` "C1 régression
V0.20" valide explicitement l'invariant.

### Documentation

- CHANGELOG V0.20.0 (ce fichier).
- Convention `applyCommuneResolver` (CLAUDE.md V0.19) inchangée — V0.20 est
  une extension dans le même pattern.

### Coordination apply migration SQL

⚠️ La migration `20260523T144500_rpc_count_finess_by_commune.sql` doit être
appliquée MANUELLEMENT dans le dashboard Supabase SQL editor AVANT le push
code (canal `T-format` non supporté par CLI Supabase, cf. mémoire
`migration-autoapply-deferred`). Sans ça, le tool en prod throw
"function count_finess_by_commune does not exist" sur tout appel avec
`code_insee` ou `nom_commune`.

## [0.19.0] — 2026-05-23 (`nom_commune` resolver — Geo Intel friendly)

### Added — paramètre `nom_commune` sur 3 tools MCP

- **`nom_commune` (string)** accepté en alternative à `code_insee` sur :
  - `etablissements_finess_by_categorie`
  - `panorama_sante_territoire`
  - `densite_professionnels_sante`

  Le serveur résout en interne via `geo.api.gouv.fr` (DINUM/Etalab, même
  source que `autocomplete_commune`). Match exact case-insensitive + accents
  normalisés (NFD + `\p{M}`) post-API pour éliminer le bruit fuzzy
  (`Mont-Saint-Martin` n'est plus retourné sur recherche `Saint-Martin`).
  Économie consommateur Geo Intel : **2 round-trips MCP → 1 (~5s/appel
  commune)**. Rétro-compatibilité totale `code_insee` + `departement`.

### Added — erreurs structurées JSON-RPC `error.data` (propagation `err.cause`)

- Patch `api/mcp.ts:384-393` : le catch root propage désormais `err.cause`
  des `RangeError({cause})` au 4ème argument de `error()` (signature déjà
  supportée). Le caller MCP peut maintenant distinguer programmiquement les
  sous-types d'erreurs sans parser le message texte.

- **4 codes d'erreur structurés** retournés via `error.data.kind` :
  - `ambiguous_commune` — N≥2 communes correspondent (top 10 par population
    décroissante via `candidates[]` + flag `truncated`).
  - `commune_not_in_department` — nom existe mais hors du `departement`
    fourni (avec `matches_in_other_dept` pour suggérer les options).
  - `unknown_commune` — nom inexistant, avec `hint` pédagogique
    (« utiliser le nom officiel complet, ex. 'Saint-Martin' »).
  - `redundant_commune_params` — XOR violation (params zone incompatibles).

### Added — sémantique conditionnelle `departement` (hint resolver)

- Quand `nom_commune` est combiné avec `departement`/`code_dept`, le dept
  agit comme **hint de désambiguïsation** (filtre les homonymes type
  Saint-Martin), PAS comme scope de calcul. Le tool calcule sur la commune
  résolue. Sur `densite_professionnels_sante`, `code_dept` a donc une
  sémantique conditionnelle :
  - `code_dept` seul = scope département entier (comme avant)
  - `code_dept` + `nom_commune` = hint resolver (calcul commune)

  Documenté explicitement dans la `description` du tool (LLM-facing).

### Added — architecture interne (3 nouveaux fichiers)

- `api/_lib/resolve-commune.ts` : helper sous-jacent `resolveNomCommune()` +
  type discriminé `ResolveCommuneResult` (jamais throw, retourne toujours
  un résultat structuré). Source `geo.api.gouv.fr` + filtre `codeDepartement`
  natif côté API.
- `api/_lib/apply-commune-resolver.ts` : helper boundary partagé
  `applyCommuneResolver()` + format messages erreurs. Câble le XOR strict +
  traduit les `ResolveCommuneError` en `RangeError({cause})` pour propagation
  JSON-RPC.
- Extension lib `src/territoire/communes.ts` : `SearchCommunesOptions`
  accepte un nouveau champ optionnel `codeDepartement` (param natif
  transmis à `geo.api.gouv.fr`). Rétro-compatible.

### Changed — cassures mineures documentées

- **`etablissements_finess_by_categorie`** : introduction du **XOR strict**
  entre `departement`, `code_insee`, `nom_commune`. Avant V0.19 :
  `departement + code_insee` étaient AND-és silencieusement (le RPC
  `finess_by_categorie` les recevait comme filtres simultanés sans warning).
  Désormais : erreur explicite `redundant_commune_params`. Aligne le contrat
  avec `densite_professionnels_sante` (V0.9). Aucun caller documenté ne
  dépendait du comportement AND.

- **`panorama_sante_territoire`** : `code_insee` n'est plus `required` au
  niveau JSON Schema. La validation est déplacée au handler via
  `applyCommuneResolver({requireScope: true})` pour autoriser `nom_commune`
  comme alternative. Le caller qui n'envoie ni `code_insee` ni `nom_commune`
  reçoit désormais `Scope requis : passer code_insee (5 chiffres) ou
  nom_commune (nom officiel).` au lieu de l'erreur JSON Schema. Sémantique
  fonctionnelle identique (HTTP 200 + JSON-RPC -32602 dans les deux cas).

### Fixed — régression Phase 2 sur `panorama_sante_territoire[hosted]`

- Détectée pendant la review V0.19 : le handler appelait
  `getHostedActivitiesInZone({codeInsee})` avec la variable brute `codeInsee`
  (undefined quand caller passe `nom_commune`). La lib hosted throw, capté
  silencieusement par `safeHostedFetch` (couche secondaire jamais-throw) →
  `activites_hebergees_par_famille` absent du panorama + log warn mensonger
  imputant la panne à une matview. Fix : utiliser `resolved.codeInsee` du
  resolver. Test garde-fou ajouté pour bloquer toute régression future.

### Documentation

- Design source : `docs/plans/nom-commune-resolver-v019.md` + jumeau `.html`
  (convention double livraison validation Cyril).
- Plan d'implé : `docs/plans/nom-commune-resolver-v019-plan.md` (11 tasks
  TDD step-by-step).
- Convention `applyCommuneResolver` ajoutée à `CLAUDE.md` (section
  Endpoint `api/`).

### Backlog déplacé en V0.20

- Extension `densite_etablissements_sante` au niveau commune (requiert un
  nouveau RPC SQL `count_finess_by_commune` + métadata population +
  gestion PLM). Non bloquant pour V0.19, feature additive.

## [0.18.0] — 2026-05-23 (Phase 2 — couche d'activités hébergées)

### Added — champ `activite_hebergee` sur les tools de comptage FINESS

- **Champ `activite_hebergee`** (ou `activites_hebergees_par_famille` pour
  `panorama_sante_territoire`) sur les 5 tools de comptage FINESS filtrés par
  famille mappable — compte **juxtaposé** des sites hébergeant l'activité
  correspondante sous une autre catégorie FINESS. Distinct du `count`
  principal, la `note` interdit explicitement l'addition. Doctrine : le MCP
  juxtapose, le LLM décide.
- Mapping `famille → activité hébergée` : `labo` → biologie médicale (plateaux
  hospitaliers + EFS), `pharmacie` → pharmacies à usage intérieur (PUI),
  `imagerie` → sites d'imagerie en cliniques/hôpitaux (essentiel de l'offre
  ambulatoire car la catégorie FINESS `619` est vide en pratique).
- Tools concernés : `etablissements_finess_in_radius`,
  `etablissements_finess_by_categorie`, `densite_etablissements_sante`
  (avec `densite_pour_100k_hab` calculée sur la même population que le compte
  principal), `panorama_sante_territoire` (dictionnaire multi-familles),
  `finess_sirene_coverage_in_radius`.
- Infrastructure : matview `finess_hosted_activities` (jointure RPPS×FINESS,
  seuil N≥3 calibré sur la mesure prod du 22 mai 2026), rebuild post-swap
  pattern OID chaîné dans les crons RPPS ET FINESS.

Réf : `docs/plans/completude-lentilles-phase2-{plan,mesure}.md`.

## [0.17.0] — 2026-05-22 (Phase 1 — transparence des lentilles de source)

### Added — champ `perimetre` sur les tools de comptage/densité

- **Champ `perimetre`** sur les tools de comptage/densité (FINESS, Ameli, RPPS) :
  déclare explicitement la lentille de la source (ce qui est compté/exclu) pour
  empêcher un undercount lu comme un chiffre territorial réel. Tools concernés :
  `etablissements_finess_in_radius`, `etablissements_finess_by_categorie`,
  `densite_etablissements_sante`, `densite_professionnels_sante`,
  `panorama_sante_territoire`, `finess_sirene_coverage_in_radius`,
  `professionnels_in_radius`, `professionnels_par_specialite_dept`,
  `professionnels_rpps_in_radius`, `professionnels_rpps_par_dept`.
- Note de lentille dans les descriptions des tools FINESS famille.

### Fixed — codes catégorie FINESS manquants au catalogue

- Catalogue FINESS : 5 codes catégorie vivants en prod mais non répertoriés
  ajoutés — `610`/`612` (labos autonomes → famille `labo`), `628`/`629`
  (pharmacies → `pharmacie`), `695` (GCS → `groupement`).

### Fixed — exactitude du champ `perimetre` (revue pré-release)

- **`await withFreshness` manquant** — sur `etablissements_finess_in_radius` +
  `etablissements_finess_by_categorie` le pattern `const result = withFreshness(...)`
  (sans `await`) spreadait une `Promise` dans `withPerimetre`, qui jetait
  silencieusement le champ `perimetre` à l'unwrap du thenable. Corrigé +
  contrainte de type durcie (`withPerimetre<T extends object & { then?: never }>`)
  pour transformer ce bug en erreur de compilation.
- **`panorama_sante_territoire`** — le `perimetre` annonçait « Tous les
  établissements FINESS » alors que la lib ne compte que `DEFAULT_FAMILLES`
  (sur-comptage silencieux). `perimetre` reflète désormais les familles
  réellement comptées ; cas `finess_familles: []` bascule sur `RPPS_PERIMETRE`
  (volet FINESS désactivé).
- **`finess_sirene_coverage_in_radius`** — même classe de bug : appel sans
  `familles` → la lib auto-dérive depuis le NAF (`familles_auto_derivees`),
  mais le `perimetre` annonçait « Tous les établissements FINESS ». Résolu en
  consommant `result.familles_auto_derivees`.
- **+10 tests handler-level** verrouillent la présence et l'exactitude de
  `perimetre` sur les 10 tools concernés (couverture désormais complète).

Réf : `docs/plans/completude-lentilles-sources.md`.

## [0.16.0] — 2026-05-22 (fix succession M&A — verifier_site_actif)

### Fixed — faux verdict « fermé » sur les sites de santé repris (M&A)

`verifier_site_actif` — et les 3 tools partageant le resolver SIRET
(`historique_etablissement`, `reconcilier_finess_sirene`, `inspect_site`) —
déclarait « fermé » des sites en réalité actifs dès lors qu'ils avaient changé
d'exploitant (rachat). Faux négatif silencieux, prouvé prod sur 2 labos de
Neuilly-sur-Seine repris par Biogroup (ex-BioÉpine). Défaut structurel : touche
toutes les familles FINESS où il y a de la consolidation (pharmacies, EHPAD,
imagerie, cliniques).

Cause-racine : le moteur de résolution SIRET (`resolveSiretsForFiness`)
choisissait le `best_match` d'une adresse par ressemblance d'adresse seule — le
statut `actif` n'était jamais un critère. Quand un ancien SIRET fermé et un
repreneur actif coexistaient au même point, l'ancien fermé l'emportait.

- **L1** — le fallback géographique `/near_point` est désormais armé aussi
  quand le `best_match` trouvé est FERMÉ (avant : seulement quand aucun
  best_match). Sans ça, un repreneur actif d'un autre SIREN restait invisible
  du pivot RPPS.
- **L2 / L3** — refonte de la cascade de désambiguïsation : étape « actif
  prime » placée AVANT le name filter. Quand ≥ 1 candidat actif est co-localisé
  avec le FINESS, le `best_match` est arbitré parmi les actifs ; les SIRET
  fermés du site restent dans `candidates[]` (timeline) mais ne sont plus
  best_match-éligibles.
- **Co-localisation par distance géodésique** (nouvelle primitive
  `core/geo-distance.ts` — haversine) plutôt que par score d'adresse Dice : le
  Dice ne discrimine pas le numéro de voie. Seuil 50 m, calibré prod.
- **Garde-fou faux positif inverse** : un site réellement fermé reste
  « fermé » — un voisin actif à une autre adresse (> 50 m) n'est jamais promu.

### Added — champ `succession` sur `verifier_site_actif`

Nouveau champ `succession` (`{ detected, exploitants_precedents[] }`) : trace
brute des SIRET fermés co-localisés avec le repreneur actif retenu. Matière
pour un caller d'analyse M&A — le tool ne qualifie PAS la succession de
« rachat » (interprétation, hors du périmètre « faits bruts » du MCP).

### Validation prod

Prouvé sur l'endpoint de production : les 2 labos de Neuilly basculent
« fermé » → « actif », un échantillon de 10 sites « BioÉpine » donne 10/10
« actif », un site réellement fermé (PMA Chérest) reste « fermé ». Cf.
`scripts/test-live-v016-succession.ts` et le cadrage
`docs/plans/verifier-site-actif-succession-fix.md`.

## [0.15.0] — 2026-05-22 (precise_only Ameli + fix description geo_precision)

### Fixed — description périmée `professionnels_in_radius` (suite Chantier C V0.14.0)

V0.14.0 a rendu les coordonnées Ameli HYBRIDES (~77 % adresse BAN précise,
~23 % centroïde commune) et exposé `geo_precision` PAR résultat — mais la
**prose de description** du tool `professionnels_in_radius` annonçait toujours
en dur `geo_precision: "centroide_commune"` et « Précision géo : centroïde
commune » pour TOUS les PS. Le champ `geo_precision` par-résultat était correct
depuis V0.14.0 ; seule la description (lue au tool-discovery) était fausse.
Conséquence : un LLM lisant cette description en concluait que les coords Ameli
sont inexploitables pour un classement individuel et **sous-utilisait la donnée
précise** (~77 % du référentiel).

- **Description réécrite** : précision HYBRIDE explicite (split ~77/~23
  chiffré), les 2 valeurs canoniques `geo_precision` ∈ {`"adresse"`,
  `"centroide_commune"`} documentées avec leur sémantique respective, consigne
  « lire `geo_precision` PAR résultat ». Alignée sur le jumeau RPPS
  `professionnels_rpps_in_radius`, sans la 3ᵉ valeur `etablissement_finess`
  (pas de FINESS join côté Ameli).
- **Test garde-fou B5** (`api/tools.test.ts`) mis à jour : intitulé et
  assertions assumaient l'ancienne sémantique « 100 % centroïde commune ».
  Vérifie désormais les 2 valeurs `geo_precision`, le split chiffré, l'absence
  de `etablissement_finess`, et le maintien de l'avertissement intra-commune
  pour la branche centroïde résiduelle.

### Added — `precise_only` sur `professionnels_in_radius` (Ameli)

`professionnels_in_radius` gagne le paramètre `precise_only` (boolean, défaut
false) — jumeau du `precise_only` de `professionnels_rpps_in_radius` (V0.12.0).
À `true` : exclut les PS au centroïde commune, ne renvoie que les ~77 %
géocodés à l'adresse BAN (`distance_km` exacte au m près) — pour les rayons
courts (<3 km) et le classement intra-commune.

- Migration `20260522T003000_ameli_in_radius_precise_only.sql` : la RPC
  `ameli_in_radius` gagne `p_precise_only BOOLEAN DEFAULT FALSE`. Corps réécrit
  en `RETURN QUERY EXECUTE format(...)` (même pattern que
  `ameli_by_specialite_dept`) : le fragment `%s` injecte le LITTÉRAL
  `AND geom_source = 'ban_address'` quand precise_only, et `EXECUTE` force un
  custom plan à chaque appel. Sans ça, un generic plan plpgsql rendrait le
  GiST partiel `annuaire_ameli_geog_precise_gist` inéligible → repli GiST
  global + Filter → 57014 en zone dense (piège prouvé prod RPPS). `false`
  (défaut) = comportement V0.14.0 inchangé. GATE EXPLAIN prod passé le
  2026-05-22 (149 ms précis / 52 ms hybride, Index Scan partiel confirmé).
  Détail : en-tête de la migration + `docs/plans/ameli-precise-only.md`.
- `getAmeliInRadius` (lib) : champ `preciseOnly?: boolean`, garde `RangeError`
  sur input non-boolean, note metadata explicite quand `precise_only=true` +
  0 résultat (suggère le mode hybride). Passe au client Supabase untyped (le
  param RPC est absent des types générés tant que la migration n'est pas
  propagée).
- `professionnels_in_radius` (tool) : schéma `precise_only:boolean`, handler
  `coerceBoolean`, description enrichie.
- Tests : propagation RPC, défaut explicite, note 0-résultat, garde lib
  (`ameli-db.test.ts`) + garde-fou schéma/boundary (`api/tools.test.ts`).

## [0.14.0] — 2026-05-21 (Chantier C : géocodage Ameli — centroïde commune → adresse précise)

### Added — `geom_source` Ameli + `ban_join` cron Ameli

Les 4 tools Ameli (`professionnels_in_radius`, `professionnels_par_specialite_dept`,
`centres_sante_in_radius`, `centres_sante_by_finess`) servaient des coordonnées
au **centroïde commune** (~3 km). Le tri par distance et les recherches en
rayon court étaient inutilisables en zone dense (Paris notamment) — même
classe de bug que côté RPPS pré-V0.12 (`ban_join`). Cf. plan détaillé
`docs/plans/ameli-geocoding.md`.

**Cadrage prouvé prod 2026-05-21** : sur 462 668 PS Ameli, 100 % ont les 3
segments de clé (adresse + CP + INSEE) → tous géocodables. Le cache
`geocoded_addresses` partagé avec RPPS contient déjà 295 660 entries
acceptées dont **33 % matchent un échantillon Ameli aléatoire** → ~150 K PS
seront géocodés **immédiatement** à la 1ʳᵉ application, sans backfill BAN
préalable. Option A (cache partagé) retenue contre Option B (cache dédié) —
zéro migration cache, croissance organique. Cf. `docs/plans/ameli-geocoding.md`
§ « Décision Option A ».

**Architecture** : clone fidèle du pattern `ban_join` keyset RPPS prouvé prod
(1 065 291 rows posés run #13). Les 3 RPC du pipeline Ameli sont des jumeaux
stricts des RPC RPPS, prédicat éligibilité simplifié (`commune_centroid AND
adresse IS NOT NULL` — pas de FINESS join côté Ameli) :

- `ingest_analyze_ameli_staging()` : `ANALYZE` post-bulk-INSERT, avant le
  `ban_join` (sans stats fraîches, la jointure cache peut basculer en seq
  scan plein → 57014 zone dense).
- `ingest_apply_ameli_ban_join_batch(p_after, p_limit)` : `UPDATE` ensembliste
  cache → staging, curseur keyset (jamais sentinelle — cf. gotcha CLAUDE.md).
- `ameli_measure_ban_to_geocode()` : observabilité best-effort, logge le delta
  cache dans `ingest_log.ban_eligible_distinct` + `ban_to_geocode_distinct`
  (réutilise les colonnes RPPS 20260520T000000, partagées via `source`).

Toutes en `SET statement_timeout='55s'` (< cap passerelle PostgREST 60 s,
gardé par `enrichment-statement-timeout.test.ts` étendu).

### Added — colonne `annuaire_ameli.geom_source` + GiST PARTIEL ban_address

- `ALTER TABLE annuaire_ameli ADD COLUMN geom_source TEXT NOT NULL DEFAULT
  'commune_centroid' CHECK (… IN ('commune_centroid', 'ban_address'))`.
- `CREATE INDEX annuaire_ameli_geog_precise_gist ON annuaire_ameli USING GIST
  (geog) WHERE geom_source = 'ban_address'` — jumeau de `rpps_geog_precise_gist`,
  prêt pour la future branche `precise` des tools radius (un GiST global ferait
  remonter le cluster co-localisé `commune_centroid` → 57014 zone dense,
  gotcha CLAUDE.md prouvé prod RPPS 2026-05-19).
- `ingest_create_annuaire_ameli_staging()` mirrore prod ↔ staging : 9 index
  (5 base + 2 composites V0.4.1 + 1 covering V0.9.4 + 1 GiST partiel
  Chantier C). Sans ce miroir, le RENAME du swap reverte le partiel.
- Gardes-fou étendus : `staging-parity.test.ts` whiteliste explicitement le
  GiST partiel et assert prédicat byte-identique prod ↔ staging-create.

### Added — exposition `geo_precision` au caller MCP (per-result + global dynamique)

- `ameli_in_radius` et `ameli_by_specialite_dept` retournent `geom_source TEXT`.
- `RawAmeliRow.geom_source` mappé vers `PerResultGeoPrecision = "adresse" |
  "centroide_commune"` (jamais "centroide_commune" quand la coord est BAN).
- Fenêtre transitoire code↔migration : `geom_source` absent → fallback
  `"centroide_commune"` conservateur (on ment vers le bas, jamais vers le haut).
- 3 tests unitaires : HIT BAN, MISS centroïde explicite, RPC pré-migration
  (fallback).
- **Étiquette globale `query_metadata.geo_precision` dynamique** (parité Fix
  #4 RPPS V0.13.0) : `ameliRadiusMetadata` / `ameliDeptMetadata` émettent
  désormais `centroide_commune_ameli_mixte` (vs ancien `centroide_commune_ameli`
  qui annonçait ~3 km en dur). `refineAmeliGeoPrecisionLabel` raffine
  post-RPC selon la distribution effective :
  - 100 % adresse → `centroide_commune_ameli_precis_uniquement`
  - 100 % centroïde → `centroide_commune_ameli_centroide_uniquement`
  - mixte → étiquette mixte conservée
- Note nuancée short-radius (radius<3km) au lieu de la note « FAUX négatif »
  générique : la branche précise (~77 % des PS Ameli post-géocodage) reste
  fiable, le caller LLM peut se fier à `distance_km` quand
  `geo_precision='adresse'`. Validation prod : Paris 500m médecins =
  `precis_uniquement`, Mayotte 976 = mixte effectif.
- Ancien `centroide_commune_ameli` marqué `@deprecated` mais conservé pour
  rétrocompat des clients qui auraient caché la string.
- Tests dédiés : 9 nouveaux tests `refineAmeliGeoPrecisionLabel` (jumeau
  exact des tests RPPS Fix #4).

### Fixed — `FORCE_REINGEST=1` câblé côté cron Ameli (asymétrie corrigée)

`scripts/ingest/ameli.ts` ne câblait PAS l'env `FORCE_REINGEST` (alors que
RPPS oui depuis V0.12.2). Conséquence : après le backfill BAN Ameli, le
cron court-circuitait sur `same checksum`, le `ban_join` ne tournait jamais.
Câblage ajouté via `isForceReingestEnv(process.env.FORCE_REINGEST)`,
strictement aligné sur `rpps.ts:256`. Flag **ponctuel par contrat**
(`isForceReingestEnv(undefined) === false`) — aucun risque de re-ingest
automatique à chaque cron.

### Added — étape `ban_join` dans le cron Ameli (`scripts/ingest/ameli.ts`)

3 sous-steps insérés entre `validate coherence` et `atomic swap` :

1. **5b** `ingest_analyze_ameli_staging` (fail-loud)
2. **5c** `ameli_measure_ban_to_geocode` (best-effort, logue dans `ingest_log`)
3. **5d** `runKeysetRpc("ingest_apply_ameli_ban_join_batch", …)` — pattern
   keyset rodé prod RPPS

Aucun appel BAN API dans le cron (dead-end prouvé : `CREATE INDEX` lourd ou
géocodage synchrone via PostgREST = cap passerelle 60 s structurel). Le cron
**applique seulement** le cache existant. Le re-remplissage du cache reste
manuel (`ban-backfill.mjs` adapté Ameli, hors cron — même dette que RPPS).

### Backfill manuel post-merge (action ops requise)

Pour viser un hit rate immédiat > 80 % au lieu de 33 % à la 1ʳᵉ application,
lancer `ban-backfill.mjs` adapté Ameli après merge (~52 min pour ~313 K
adresses, hors cron). Décrit en P1 du backlog (Phase 2 BAN automatisation).

### Migrations (à appliquer manuellement via dashboard SQL editor)

- `20260521T100000_ameli_geom_source.sql`
- `20260521T101000_ingest_create_annuaire_ameli_staging_with_geom_source.sql`
- `20260521T102000_ameli_ban_join_and_measure.sql`
- `20260521T103000_ameli_rpc_expose_geom_source.sql`

Naming T-format → CLI Supabase SAUTE (cf. gotcha CLAUDE.md V0.12.3). Le
fichier consolidé `dist/cadrage/apply-prod.sql` permet de coller les 4 en
une seule passe.

### Acceptance prod (post-application)

- `SELECT count(*) FROM annuaire_ameli WHERE geom_source = 'ban_address'` →
  ~150 K immédiat (hit rate 33 % cache existant), ≥ 350 K post-backfill.
- `professionnels_in_radius` Paris 500 m profession=`10` : distances variées
  (pas toutes ~3 km), `geo_precision='adresse'` dominant.
- Cron Ameli complet < 65 min.
- `ingest_log` : `ban_eligible_distinct` + `ban_to_geocode_distinct` non NULL.

## [0.13.3] — 2026-05-21 (KNN GiST sur `rpps_in_radius` — fix timeout zone dense)

### Fixed — Timeout `professionnels_rpps_in_radius` en zone dense (chantier A backlog)

L'outil `professionnels_rpps_in_radius` time-outait sur grand rayon + zone
dense (cas démo : Neuilly 2 km, tous PS). Cause-racine identifiée par
diagnostic prod `EXPLAIN ANALYZE BUFFERS` (discipline cardinale « prouver
la cause par la prod, jamais par inférence ») :

- **`ORDER BY ST_Distance(r.geog, v_point) LIMIT N` ne déclenche pas le KNN
  GiST.** Le planner ramène TOUTES les lignes du bbox `&&` (7 630 lignes
  à 2 km Neuilly post-V0.13 ban_join, cluster `ban_address` dense Paris ouest
  sur 1,14 M lignes), recalcule la distance exacte par-ligne, top-N heapsort.
- Hypothèses brief écartées par la prod : limit caller trop élevé (faux —
  clampLimit serveur à 100), branche centroid coûteuse (vraie mais
  secondaire), régression GiST partiel post-V0.13 (intact, 107 MB, prédicat
  byte-identique au RPC).

C'est le **piège V0.10.2 inversé** : V0.10.2 documentait le cluster
centroïdes commune, V0.13 a inflaté `ban_address` qui hérite du même
piège sur cluster Paris dense.

### Added — KNN PostGIS sur la CTE `precise` de `rpps_in_radius`

Migration `20260521T140000_rpps_in_radius_knn.sql` : `ORDER BY r.geog <->
v_point` (operator KNN GiST) au lieu de `ORDER BY ST_Distance(...)`. L'index
GiST PARTIEL `rpps_geog_precise_gist` trie en streaming par bounding box +
early-stop natif sur LIMIT.

`distance_meters` reste calculé via `ST_Distance(r.geog, v_point)` dans le
SELECT (distance géodésique exacte ; l'opérateur `<->` sur `geography`
retourne une distance bbox approximative — bonne pour le tri KNN, mauvaise
comme valeur publique). Postgres calcule les deux mais `ST_Distance` ne
tourne que sur les 100 rows post-KNN (au lieu de 7 630 pré-fix).

Contrat API préservé byte-pour-byte : signature `BOOLEAN p_precise_only`,
sentinelle P0002 (matview vide), tri global UNION ALL `ORDER BY
distance_meters, id LIMIT p_limit`. Aucun changement côté caller MCP.

### Mesures prod avant / après

| Test (Neuilly 2 km, tous PS, limit 100) | Pré-fix | Post-fix | Gain |
|---|---|---|---|
| RPC hybride (cas démo)               | timeout-prone | **80,7 ms** | **>30×** |
| RPC precise_only=true                | 2 594 ms      | **56 ms**   | **×46** |
| Buffers (precise_only)               | 10 628        | **1 393**   | ×7,6 |

### Gotcha CLAUDE.md — `ORDER BY ST_Distance ≠ KNN GiST`

Ajout durable à la section « Top gotchas DB » pour tout futur `ORDER BY
distance + LIMIT N` sur `geography` :

- Utiliser l'opérateur KNN `geog <-> point` dans `ORDER BY` pour activer
  l'early-stop GiST.
- Garder `ST_Distance` dans le SELECT pour la valeur géodésique exacte.
- Vérification rapide qu'un plan utilise le KNN : `Order By: (geog <-> ...)`
  dans `Index Scan using <gist_index>` (pas un `Sort` séparé).

### Dette parquée (hors V0.13.3)

Branche centroid : `Index Scan using rpps_insee_id_idx` retire 3 368 lignes
en `Filter: r.geom_source = 'commune_centroid'` à 500 m Paris. Un index
partiel `rpps_insee_id_centroid_idx ON rpps(code_insee, id) WHERE
geom_source = 'commune_centroid'` rendrait le scan ciblé directement
(~50–100 ms gagnées par commune touchée). Coût : maintenance d'un index
supplémentaire à chaque ingestion mensuelle RPPS. À ouvrir si la branche
centroid devient le goulot. Non bloquant V0.13.3 — la branche `precise`
dominait à 96 % le temps de réponse.

### Acceptance prod

- **Neuilly 2 km hybride** (cas démo) : 80,7 ms (vs timeout-prone). Démo unblocked.
- **Neuilly 2 km precise_only=true** : 56 ms (vs 2 594 ms). ×46.

### Non-régressions

- `isNafCompatibleWithFamille` toujours utilisé par `siret-resolver.ts`
  (Resolver V2 inchangé). Les 3 cas FINESS 920028487/920028685/920000643
  ne passent pas par `rpps_in_radius`.
- 1281 unit tests verts (les tests `rpps-db.test.ts` sont mockés, n'exécutent
  pas le SQL changé).

### Application en prod

Migration appliquée manuellement via Supabase Dashboard SQL editor (canal
V0.12.3 — format `YYYYMMDDTHHMMSS_*.sql` rejeté par `supabase db push`).
Validation post-fix par `EXPLAIN ANALYZE BUFFERS` sur le cas démo Neuilly
avant le commit du code.

## [0.13.2] — 2026-05-21 (Gate NAF↔familles `finess_sirene_coverage_in_radius`)

### Fixed — Couverture FINESS↔SIRENE biaisée par les familles co-localisées

L'outil `finess_sirene_coverage_in_radius` retournait un ratio de couverture
trompeur sur deux fronts, identifiés en prod :

1. **Ratio par défaut faussé** — un appel `(naf=8690B)` sans `familles` à
   Neuilly comptait ~200 sites FINESS (hôpital + EHPAD + labos + IFSI…)
   contre une douzaine de SIRET labos DINUM → ratio ~17 alors que la
   sémantique du tool promet « à périmètre équivalent ».

2. **Matching croisé sur co-localisation** — Hôpital Franco-Britannique
   (4 rue Kléber) : 7 entités FINESS partagent l'adresse, dont un IFSI
   (famille `enfance_protection`) et un labo (famille `labo`). Le matching
   greedy best-first sur Dice 1.0 appariait l'IFSI au SIRET labo selon
   l'ordre d'insertion — fausse sous-déclaration DREES côté `finess_only`.

### Added — Gate NAF↔familles en 2 couches consolidées (additif, non-breaking)

- **Nouvelle fonction `nafToCompatibleFamilles(naf)`** dans
  `src/sante/naf-finess-mapping.ts` : inverse de `nafsForFamille`, retourne
  les familles FINESS compatibles avec un NAF (many-to-many — `8610Z` →
  8 familles hospitalières ; `8690B` → `["labo"]` uniquement). Réutilise
  la même table que `nafsForFamille` (one source of truth, round-trip
  invariant testé). Filtre défensif `DELIBERATELY_NO_NAF`.

- **Auto-derive du scope FINESS** : si caller ne passe pas `familles`,
  `getFinessInRadius` est appelé avec les familles dérivées du NAF. Le
  champ `familles_auto_derivees` (nullable, exposé dans le résultat) trace
  la décision pour le caller LLM. Cas Neuilly : `finess_sites` passe de
  ~200 à la douzaine de labos réels.

- **Intersection si `familles` explicite** : si caller passe `familles`,
  intersection avec `nafToCompatibleFamilles(naf)`. Les familles écartées
  sont exposées via `familles_excluees_naf` + caveat textuel — jamais de
  silence muet. Court-circuit (`finess_sites=0` + caveat fort) si toutes
  les familles passées sont incompatibles.

- **Pre-filter du pool FINESS** : après `getFinessInRadius`, filtre
  défensif `nafCompatiblesSet.has(famille)` → garantit que `finess_sites`,
  `finess_only_samples` et le ratio ne reflètent QUE des FINESS dans le
  scope NAF. L'IFSI Franco-Britannique disparaît du rapport (au lieu
  d'apparaître comme sous-déclaration). `console.warn` ops si jamais des
  lignes hors scope sont retournées (régression possible du restrict côté
  RPC `getFinessInRadius`).

- **Nouveau champ typé `coverage_status: CoverageStatus`** (toujours
  présent dans `CoverageResult`) :
  - `"computed"` — calcul nominal (peut retourner `finess_sites=0` sur
    rayon vide, mais le périmètre est valide).
  - `"scope_empty_unknown_naf"` — NAF non mappé vers une famille connue.
    Court-circuit ; `console.warn` ops qualifié (format invalide vs hors
    périmètre santé).
  - `"scope_empty_familles_incompatible"` — caller a passé `familles`,
    toutes incompatibles avec le NAF. Court-circuit.

  Permet au caller LLM de router sans parser les `caveats[]`. Le caveat
  textuel reste exposé en parallèle (lecture humaine).

### Internal — refactoring code-reuse

- `normalizeNafCode` extrait + exporté depuis `naf-finess-mapping.ts`,
  réutilisé dans `coverage.ts` (`etabMatchesNaf` consomme désormais le
  helper partagé au lieu d'un `normalizeNafForCompare` local quasi-identique).

- Helper privé `buildEmptyCoverageResult` factorise les 16 champs du
  shape `CoverageResult` à 0 (anti-drift quand un futur champ est ajouté
  au type).

### Acceptance prod

- **Franco-Britannique (4 rue Kléber)** avec `naf=8690B` : doit
  `matched_count=1` (labo seul), `finess_sites=1`, IFSI absent de tout
  le rapport, `coverage_status="computed"`.
- **Neuilly** avec `naf=8690B` sans `familles` : doit
  `familles_auto_derivees=["labo"]` visible, `finess_sites` réduit à la
  douzaine de labos (au lieu de ~200 sites tous types).

### Tests

- 8 nouveaux tests `nafToCompatibleFamilles` (many-to-many, normalisation,
  invariants `DELIBERATELY_NO_NAF` + round-trip).
- 9 nouveaux tests `coverage.ts` (gate Franco-Britannique, auto-derive
  many-to-many 8610Z, familles incohérentes, intersection partielle,
  3 cas `coverage_status`).
- Tests 920028487/920028685/920000643 du Resolver V2 inchangés
  (`coverage.ts` n'importe pas `siret-resolver.ts` ; pas de risque
  régression).

### Non-régressions garanties

- Resolver V2 / `verifier_site_actif` / `inspect_site` / Reconciler RPPS
  intacts (gate `isNafCompatibleWithFamille` toujours utilisé par
  `siret-resolver.ts` côté DINUM `/near_point`, non touché).
- Suite unit complète : 1281 tests verts (vs 1278 avant la release —
  3 nouveaux tests `coverage_status`).

## [0.13.1] — 2026-05-21 (Raffinements désambiguïsation Resolver V2)

### Added — Sous-score nom + succession SIRET dans `verifier_site_actif`

Le fallback géo V0.13.0 (DINUM `/near_point` + gate NAF) tranchait sur
score d'adresse seul : insuffisant pour 2 cas observés en prod sur FINESS
920028487 (LBM EYLAU UNILABS Victor Hugo, chemin fallback car biologistes
non RPPS-déclarés) :

1. **Co-locataire NAF-compatible hors-sujet** — un cabinet PMA (CHOUAIEB,
   SIRET 93354857000029, NAF 8690B) à la même adresse passait le gate NAF
   et créait une ambiguïté `disambiguation_status: "ambiguous"` alors que
   sa raison sociale n'avait aucun rapport avec le labo EYLAU.

2. **Succession temporelle de SIRET** — deux SIRET du même SIREN 784652026
   EYLAU UNILABS à la même adresse (27 Bd Victor Hugo), l'un fermé (...070,
   ouvert 2013), l'autre actif (...419, ouvert 2025-09-08). Pas une
   ambiguïté d'entreprise — juste une réorganisation administrative.

V0.13.1 corrige ces 2 cas via une cascade de désambiguïsation enrichie :

- **Nouveau champ `score_nom: number | null`** sur `SiretCandidate` (type
  public exposé via `verifier_site_actif.candidates[]` /
  `inspect_site.statut_site` / `reconcilier_finess_sirene.candidates[]`).
  Score Sørensen-Dice nom FINESS ↔ raison sociale UL (`raison_sociale_ul`).
  `null` quand `raison_sociale_ul` absent (RPPS-only sans cross-vérification
  DINUM) — l'absence ne disqualifie pas.

- **Constante `NAME_DISQUALIFY_THRESHOLD = 0.2`** appliquée uniquement dans
  `tryAddressFallback` (jamais sur le chemin RPPS direct où le signal métier
  prime). Seuil très bas pour préserver les cas M&A (rebranding type
  DIAGNOVIE → BIOGROUP NORD, Dice ~0.1 mais protégé par le chemin RPPS).

- **2 nouveaux variants `DisambiguationStatus`** :
  - `"by_name_score"` : ≥ 1 candidat disqualifié par score nom, 1 seul reste
  - `"by_active_succession"` : > 1 candidat post-gate partagent (SIREN,
    adresse normalisée), ≥ 1 actif → on retient l'actif le plus récent
    (`date_creation` desc, tie-break SIRET asc pour déterminisme)

- **Cascade 5 étapes factorisée** dans `disambiguateFallbackCandidates`
  (helper privé) : `single_after_gate` → `by_name_score` → `by_active_succession`
  → `by_rpps_signal` → `ambiguous`. Préserve strictement les cas pré-V0.13.1
  (test "2 labos co-localisés ex-aequo → ambiguous" reste vert).

- **Tie-breaker sur `compareByScoreDesc`** : tri `score_adresse desc → score_nom desc
  → siret asc` pour stabilité des snapshots quand 2 candidats ont des scores
  d'adresse identiques. N'affecte pas les cas single-candidat (Chérest 920028685
  ferme, Franco-Britannique 920000643 actif : non-régressions gardées par tests).

- **`console.warn` audit ops** quand le name filter élimine TOUS les
  candidats post-gate NAF (cas pathologique : gate NAF anormalement
  permissif). Préfixe `[france-data-mcp]` conforme convention lib OSS.

- **5 nouveaux tests** dans `cross-source.test.ts > "Resolver V2 fallback géo"` :
  - Raffinement #2 : CHOUAIEB hors-sujet écarté par score nom
  - Raffinement #3 : succession SIRET fermé+actif retient l'actif
  - Cas combiné EYLAU Victor Hugo (3 candidats : 2 EYLAU + 1 CHOUAIEB)
  - Garde-fou `score_nom: null` (raison_sociale_ul absente → non disqualifié)
  - Garde-fou Chérest non-régression chemin RPPS direct (verdict ferme préservé)

### Fixed — Gate adresse fallback (prod-validé sur EYLAU 920028487)

Le 1er passage de V0.13.1 (commit `b0be43f`) ne tranchait PAS le cas réel
EYLAU 920028487 en prod (test live `scripts/test-live-v0131.ts` : verdict
restait `indetermine` + `ambiguous`, 4 candidats). Cause-racine prouvée par
dump live des candidats :

- 3 SIRET EYLAU (SIREN 784652026) co-existent à Neuilly : `...070 fermé`
  + `...419 actif` au 27 Bd Victor Hugo + `...039 actif` au 34 Avenue du
  Roule (autre site EYLAU à ~150 m, capté par /near_point).
- Le candidat ...039 (score_adresse 0.568, score_nom 0.6) passait le name
  filter (`score_nom >= 0.2`) mais l'active succession ne se déclenchait
  pas (adresse différente du groupe Victor Hugo) → cascade tombait en
  `by_rpps_signal` (échec : RPPS vide) → `ambiguous`.

**Fix prod-validé** : nouveau gate adresse en étape 0 de
`disambiguateFallbackCandidates` (seuil `BEST_MATCH_THRESHOLD = 0.6`,
aligné sur le chemin RPPS direct). Un candidat fallback qui n'atteint pas
ce seuil n'est PAS considéré pour le best_match (mais reste dans
`candidates[]` pour audit caller). Élimine SIRET ...039 → 2 candidats au
27 Bd Victor Hugo → succession déclenche → best_match = SIRET ...419 actif.

Discipline appliquée : **prouver-par-la-prod avant push** (cf. memory
`prove-rootcause-by-prod`). Le commit initial passait /simplify + /review
P1+P2 mais le test live a réfuté l'inférence "name filter + succession
suffisent". Une inférence /review-validée reste une inférence — `b0be43f`
shippé tel quel aurait raté EYLAU en prod. Le script `scripts/test-live-v0131.ts`
est conservé pour future référence (suppression possible après confirmation
prod en V0.13.2+).

- **Test garde-fou** : `Raffinement gate adresse fallback — site même SIREN
  hors-périmètre écarté du best_match` reproduit exactement le pool prod
  EYLAU (3 SIRET, dont 1 hors-périmètre adresse) et asserte que le best_match
  est le SIRET actif Victor Hugo, pas l'Avenue du Roule.

- **Test artificiel "labo/école Franco-Britannique"** aligné : le mock fixait
  des adresses DINUM divergentes du FINESS fake — l'invariant testé étant le
  gate NAF (école écartée), les adresses sont maintenant cohérentes avec le
  FINESS fake (passe le gate adresse 0.6 + reste valide pour le gate NAF).

### Changed

- **Helper `computeNameScore(finessNomNorm, nomComplet)`** : factorise les
  2 sites historiques de calcul score nom (`mergeOrInsertDinumCandidate` +
  bloc d'injection fallback). Garantit la sémantique partagée "nomComplet
  absent → score null" sans dérive.

- **Helper `compareNullableDesc(a, b)`** : factorise le tri descendant
  null-tolérant (nulls en queue). Utilisé 2× dans `compareByScoreDesc`
  pour la double comparaison `score_adresse` puis `score_nom`.

- **Helper `disambiguateFallbackCandidates(candidates, rppsSirets)`** :
  extraction de la cascade 5 étapes hors de `tryAddressFallback` (était
  ~25 lignes inline, devient ~50 lignes lisibles avec invariants explicites).

### Type contract (note)

`SiretCandidate.score_nom` est **un champ requis** (non-optionnel) ajouté
au type public exporté. Les consommateurs npm qui construisent un littéral
`SiretCandidate` voient un break TS strict. Lib en V0.x (semver libre) →
acceptable mais documenté.

## [0.13.0] — 2026-05-21

### Added — Resolver V2 (chantier majeur croisement FINESS↔SIRENE)

Le pivot RPPS→DINUM V0.7 couvre mal certains cas pourtant courants :
laboratoires de biologie dont les biologistes ne déclarent pas leur site
au RPPS, EHPAD/pharmacies/centres techniques sans titulaire RPPS rattaché,
et déménagements (PMA Chérest → Ambroise Paré : SIRENE sait au 1er septembre
2025, mais V0.7 ne pouvait pas le détecter sans pivot RPPS exploitable).

V0.13 introduit un **fallback géographique** déclenché quand `best_match`
reste null après la cascade V0.7 ET que DINUM a répondu sans erreur. Le
fallback appelle DINUM `/near_point` (rayon 150 m sur les coords FINESS)
filtré par les NAF compatibles avec la famille FINESS du site source.
Un **gate d'activité** (mode many-to-many) éliminate les candidats hors
secteur, préservant le garde-fou Franco-Britannique (un labo ne sera jamais
rattaché à un IFSI co-localisé).

- **Nouveau module `src/sante/naf-finess-mapping.ts`** : table NAF ↔ famille
  FINESS many-to-many calibrée sur la nomenclature NAF rév.2 + taxonomie
  DREES. Helpers publics `nafsForFamille()` + `isNafCompatibleWithFamille()`.
  Familles `groupement` (GCS/GCSMS) et `autre` listées dans
  `DELIBERATELY_NO_NAF` → fallback désactivé pour elles (skip silencieux,
  préserve le garde-fou). Imagerie inclut 8622A (radio libérale) + 8690F
  (centres en SCM/SEL). 20 tests d'invariant (couverture complète des
  familles, parité NAF_SANTE, normalisation casse/point/espace).

- **Traçabilité Resolver V2 exposée** sur les 3 tools publics
  (`verifier_site_actif`, `historique_etablissement`, `reconcilier_finess_sirene`)
  + propagation dans `inspect_site.statut_site` :
  - `method`: `"rpps"` (V0.7 nominal) / `"address_fallback"` (RPPS vide) /
    `"mixed"` (RPPS partiel + fallback complète)
  - `fallback_reason`: `"no_rpps"` / `"no_best_match_with_clean_dinum"` /
    `"no_naf_mapping_for_famille"` / `"no_finess_coords"` / `null`
  - `naf_filter_used`: NAF passés à `/near_point` (audit + observabilité)
  - `disambiguation_status`: `"single_after_gate"` / `"by_rpps_signal"` /
    `"ambiguous"` / `"not_applicable"`

- **Préfixe LLM-friendly dans `explication`** : quand le SIRET vient du
  fallback, le texte commence par
  `[Resolver V2 : SIRET résolu via fallback géographique DINUM /near_point —
  NAF 8690B, single_after_gate]`. Cas nominal V0.7 : pas de préfixe.

- **Désambiguïsation `ambiguous`** : message d'explication dédié quand
  plusieurs candidats matchent la famille FINESS via fallback géo sans
  signal RPPS pour départager (`best_match: null` + candidats listés pour
  intervention manuelle).

- **8 nouveaux tests dédiés fallback** dans `cross-source.test.ts > "Resolver
  V2 fallback géo"` + **2 fixtures cas réels** :
  - Eylau Victor Hugo (RPPS vide labo → fallback retrouve le SIRET labo)
  - PMA Chérest (déménagement détecté, `method="mixed"`, ancien + nouveau
    SIRET exposés)
  - Hôpital Franco-Britannique 4 rue Kléber (co-localisation labo/école →
    gate écarte l'école 8542Z)
  - 2 labos co-localisés ex-aequo → `disambiguation_status: "ambiguous"`
  - Famille `groupement` GCS → fallback skip silencieux (`searchEntreprises`
    JAMAIS appelée)
  - Famille `autre` → skip silencieux
  - `coords: null` → skip silencieux
  - DINUM en erreur → fallback ne se déclenche pas (Q1 verrouillée)
  - Non-régression V0.7 (best_match RPPS direct → pas de fallback déclenché)

### Changed

- **Suppression de l'early return RPPS vide dans `resolveSiretsForFiness`** :
  le cas `rppsSirets.length === 0` tombe maintenant naturellement dans la
  branche fallback (cascade DINUM = no-op sur liste vide). Sémantique
  publique non-breaking (la résolution finale reste cohérente), mais le
  comportement de résultat CHANGE : un FINESS qui retournait `indetermine`
  V0.7 retournera désormais souvent `actif`/`ferme` via fallback géo. Effet
  voulu, à monitorer en prod.

- **Factorisation cascade `inspect_site` (`SiteContext`)** : `verifierSiteActif`
  et `historiqueEtablissement` acceptent un paramètre optionnel
  `context?: SiteContext` pour partager FINESS + résolution pré-chargés.
  `inspect_site` charge maintenant le contexte une seule fois et le passe
  aux 2 sous-appels (économie ~600 ms + 50 % de la charge rate-limit
  DINUM par invocation). Architecture en 2 phases : Phase A
  (`getFinessByNumFiness` + `getRppsDansEtablissement` en parallèle) →
  Phase B (`verifierSiteActif(context)` + `historiqueEtablissement(context)`
  en parallèle). Backward-compat strict : les callers MCP qui passent
  `verifierSiteActif(numFiness)` directement gardent le comportement V0.10.

- **Désync FINESS↔RPPS détectée AVANT la cascade** : la branche
  "FINESS absent + PS RPPS rattachés" est désormais détectée par
  `inspect_site` AVANT d'appeler la cascade RPPS→DINUM (au lieu d'après le
  verifier), économisant l'appel DINUM gaspillé dans ce cas pathologique
  (latence DREES 1-2 mois). Le warning console reste émis pour le signal
  opérationnel.

### Added — Fix #4 (étiquette `geo_precision` dynamique)

`rpps_in_radius` retournait systématiquement
`geo_precision: "centroide_commune_ans_mixte"` même quand 100 % des résultats
étaient en précision exacte (`adresse` BAN ou `etablissement_finess`). Un
caller LLM lisait l'étiquette globale au lieu d'inspecter chaque row et
sous-estimait la qualité des données. Bug reporté par Claude.ai lors du test
utilisateur initial.

- **Nouveau helper `refineRppsGeoPrecisionLabel(rows, baseMeta)`** dans
  `src/core/query-metadata.ts` (factory pure) qui post-calcule l'étiquette
  globale selon la distribution effective des rows. 2 nouvelles valeurs
  `GeoPrecision` :
  - `centroide_commune_ans_precis_uniquement` (100 % rows précis)
  - `centroide_commune_ans_centroide_uniquement` (100 % rows centroïde)
  - Mixte effectif → étiquette `mixte` préservée (comportement V0.12 strict).
- **`CENTROID_PRECISIONS` converti en `Record<GeoPrecision, boolean>` via
  `satisfies`** : TS compile-fail si une future valeur de `GeoPrecision`
  n'est pas classée explicitement (même garde-fou que `SOURCE_NOTE`).
- **Filtre note `shortRadiusMixed` mensongère** : la note injectée par
  `rppsRadiusMetadata` quand radius < 3 km dit "la branche précise (~68,5 %)
  reste fiable, passer `precise_only: true`" — devient MENSONGÈRE après
  refine vers `_centroide_uniquement` (0 % de précis). Filtrée via la
  signature `"La branche précise"`. Test garde-fou bidirectionnel.
- **`console.warn` LOUD sur drift RPC** : row sans `geo_precision` typé
  (régression RPC, ancien dump pré-V0.12.0) émet un warn
  `[france-data-mcp]` avant return `baseMeta`. Test garde-fou ajouté.

### Added — Fix #5 (toggle `includeDirigeants` sur `entreprises_in_radius`)

Pour les groupes type Biogroup avec 20+ dirigeants par entité, l'énumération
volume gonflait inutilement le payload (tokens LLM Geo Intel).

- **Nouveau paramètre `includeDirigeants?: boolean`** (défaut `true`,
  backward-compat strict V0.12). À `false`, strip côté handler
  `api/tools.ts` (la lib `searchEntreprises` reste neutre — cohérent avec le
  découpage `src/` ≠ `api/` de CLAUDE.md).
- **`coerceBoolean` au lieu d'un strict `!== false`** : un caller LLM qui
  stringifie `"false"` (très fréquent en JSON tool-call) voit son intention
  respectée. Uniforme avec les 12+ autres params booléens du fichier
  (`precise_only`, `dedupe_by_ps`, etc.). Garbage → `RangeError` mappé
  JSON-RPC `-32602`.

## [0.12.3] — 2026-05-20

### Added

- **Helpers défensifs uniformes pour `writeIngestLog`** : 2 nouveaux helpers
  partagés dans `scripts/ingest/shared.ts` ferment la classe de silent
  failures sur les chemins d'audit ingest :
  - `writeIngestLogFailureFallback(log, source, client?)` factorise le
    pattern défensif inline-only de `cds.ts` (stderr fallback structuré
    AVANT writeIngestLog + try/catch interne pour éviter
    `UnhandledRejection` qui avalerait `process.exit(1)`). Les 3 callers
    `rpps.ts`/`finess.ts`/`ameli.ts` qui avaient l'ordre inverse
    (writeIngestLog AVANT fallback) sont désormais protégés contre un
    throw DB qui aurait perdu le snapshot structuré.
  - `writeIngestLogSuccessSafe(log, source, client?)` clôt la dette
    symétrique sur les chemins SUCCESS : un throw catastrophique de
    `writeIngestLog` sur un run réussi côté prod (env Supabase coupée,
    réseau brut post-SWAP) perdait silencieusement l'audit row sans
    signal opérateur (pire qu'un failed perdu — l'ops croit que le cron
    n'a pas tourné). Émet `[source][ingest_log_success_fallback]`
    distinct du failed path en cas de throw. Les 5 sites success
    migrent : `rpps.ts`, `finess.ts`, `ameli.ts`, `cds.ts` +
    `shortCircuitIfSameChecksum` (court-circuit same-checksum).

- **Type `IngestStderrPrefix`** distinct d'`IngestSource` : `"finess" |
  "ameli" | "rpps" | "cds"` (vs `"ameli_ps"` côté DB). Convention
  humaine pour les logs stderr (pas grep automatique aujourd'hui),
  ancrée pour éviter typo opérateur silencieuse.

### Changed

- **`safeSerializeIngestLog` triple-safety net** : le fallback flat
  `Object.entries(log).map(String(v))` est désormais wrappé dans son
  propre try/catch, retournant une string LITTÉRALE FIXE
  `"[serialize-triple-fallback-unrenderable]"` (zéro accès dynamique sur
  `log`) si même le fallback flat throw (cas adversarials : Proxy
  révoqué sur `log.status`, `Symbol.toPrimitive` throwant). Défense
  additionnelle au CALL SITE via `serializeLogSafelyAtCallSite` privé
  qui wrappe `safeSerializeIngestLog` lui-même — garantit aux 2 helpers
  défensifs qu'ils ont TOUJOURS une string à logguer, même dans le
  scénario adversariel où `safeSerializeIngestLog` throw avant
  d'atteindre son triple-fallback.

- **`shortCircuitIfSameChecksum`** : signature durcie `tag: string` →
  `tag: IngestStderrPrefix`. Permet l'injection du paramètre `client?`
  optionnel (testabilité). Tous les callers existants compatibles
  (littéraux conformes).

### Removed

- **`pnpm db:push`** retiré du `package.json` (alias mort depuis V0.4.4 :
  le CLI Supabase rejette le format de migration `YYYYMMDDTHHMMSS_*.sql`
  utilisé par les 52 migrations récentes). Canal d'apply réel = dashboard
  SQL editor manuel — documenté dans CLAUDE.md projet section Ingestion.
  L'auto-apply via GitHub Actions a été audité et parqué (mémoire
  `migration-autoapply-deferred` — risque moyen sur les données, préférence
  safe).

### Notes maintainers

- Convention nouvelle : **tout nouveau caller ingest qui écrit dans
  `ingest_log` DOIT utiliser les helpers défensifs** (`writeIngestLogFailureFallback`
  branche échec, `writeIngestLogSuccessSafe` branche succès), pas
  `writeIngestLog` direct. Source unique du pattern de survie audit.
- Dette résiduelle parquée : `getLastSuccessChecksum` peut throw via
  `getIngestLogClient` sans try/catch dédié (silent gap noté par
  silent-failure-hunter mais hors scope V0.12.3 — pas une régression
  introduite). À traiter dans une V0.13+ ou si une trace prod apparaît.

## [0.12.2] — 2026-05-20

### Added

- **Marqueur `forced` dans `ingest_log` (P1 backlog cleanup).** Un run
  déclenché via `FORCE_REINGEST=1` (workflow_dispatch) qui réingère
  pleinement alors que le CSV upstream est byte-identique au dernier
  success était jusqu'ici indistinguable d'un cron normal en audit.
  Ajout d'une colonne `forced BOOLEAN NOT NULL DEFAULT FALSE` peuplée
  par `shortCircuitIfSameChecksum(..., force=true)` (chokepoint unique).
  Audit : `SELECT * FROM ingest_log WHERE forced=true`. Index partiel
  `WHERE forced=true` (rare → minimal). Migration
  `20260520T140000_ingest_log_forced.sql`.

- **Helper `expectSingleRow()` partagé (P2 dette /simplify).** Le pattern
  defense-in-depth « RPC censée retourner ≤ 1 row, warne LOUD si N > 1 »
  était dupliqué inline dans `finess-db.ts` (`finess_by_num_finess`) et
  `cds-db.ts` (`centres_sante_by_finess`). Factorisé dans
  `src/sante/db-helpers.ts` — signature `(rpc, rows, identifier, hint)`,
  le hint d'investigation reste propre à chaque RPC (préserve grep ops).

- **JSON-RPC `-32700 Parse error` propre sur JSON malformé (P2 backlog
  cleanup).** Le `catch` root de `api/mcp.ts` route maintenant les
  `SyntaxError` (JSON body malformé caller-side) vers une réponse 400
  JSON-RPC `-32700` conforme spec §5.1, **sans `captureMcpError`**
  (faute caller ≠ erreur serveur). Complète le drop bot-noise
  `beforeSendEvent` côté Sentry en évitant l'appel tout court. Path
  Sentry préservé pour toute autre exception (test garde-fou).

### Changed

- **`writeIngestLog` durci contre PGRST204 transitoire.** Si la migration
  ajoutant un champ optionnel (`forced`, `ban_eligible_distinct`,
  `ban_to_geocode_distinct`) n'est pas encore appliquée en prod au moment
  où le code TS écrit dans `ingest_log`, PostgREST renvoie `PGRST204`
  (colonne inconnue) et le log entier était jusqu'ici avalé
  silencieusement (`writeIngestLog` ne throw pas). Retry défensif unique
  qui re-tente l'insert sans les champs listés dans
  `PGRST204_RECOVERABLE_FIELDS` — les marqueurs récents sont sacrifiés
  mais le reste de l'audit survit. `console.warn` explicite mentionne
  les champs droppés pour le diagnostic ops. **Convention** : tout
  nouveau champ optionnel dans `IngestLogEntry` DOIT être ajouté à
  cette liste jusqu'à propagation de sa migration en prod (puis peut
  être retiré).

- **`writeIngestLog` accepte un client optionnel en injection** pour
  faciliter le test (pattern symétrique à `runCanaryCheck`). Default
  inchangé (`getIngestLogClient()`), rétrocompat callers préservée.

### Notes maintainers

- Pour la prochaine release, **appliquer `20260520T140000_ingest_log_forced.sql`
  en prod AVANT de déployer le code TS** (best-effort — le retry défensif
  protège la fenêtre transitoire si l'ordre est inversé, mais le marqueur
  `forced` est perdu pendant cette fenêtre).
- 8 items du backlog technique initial ont été audités comme **déjà
  soldés** dans le code (`buildListQueryResult` migré, `insertStagingBatched`
  factorisé, `getUntypedAnonClient` substitué au `null as unknown as
  string`, `resolveCategorieCodes` utilisé partout, `drop-stale-previous`
  existant, circuit breaker Axiom existant, tests 429 INSEE+ANS
  existants). 1 item droppé (`count_rpps.sql` divergence — artefact
  session précédente). 1 item écarté par règle prod-first (`searchEntreprises`
  400 retry — aucune trace Sentry, défense préventive refusée).

## [0.12.1] — 2026-05-20

### Changed

- **Descriptions tools RPPS refondues pour la clarté LLM (-31 % de chars
  sur 4 tools, ~680 tokens économisés par session client MCP).** Pas de
  changement de logique runtime — refactor strings uniquement. Triggers
  d'usage et hiérarchie d'info repensés pour un LLM client (Claude.ai,
  Cursor, agents) :
  - **Action-first opening** sur les 5 tools RPPS (« Trouve », « Liste »,
    « Récupère ») — cohérence verbale, décision LLM en <30 mots.
  - **`precise_only` hoisté en lead** dans `professionnels_rpps_in_radius`
    (bloc « **Param critique** — Défaut `false` ... À `true` ... »
    AVANT les détails sur les filtres et catégories). Le défaut est
    annoncé avant le comportement opt-in.
  - **Constant `RPPS_GEO_PRECISION_HINT` factorisé** sur 3 consommateurs
    (`professionnels_rpps_par_dept`, `rpps_search_by_name`,
    `professionnel_by_rpps`) — DRY symétrique à
    `RPPS_INCLUDE_CATEGORIES_HINT`. Le tool `professionnels_rpps_in_radius`
    documente la sémantique étendue (precise_only + branches hybrides +
    couverture %) inline et n'utilise PAS ce hint court — intent volontaire
    documenté en JSDoc + gardé par test de parité.
  - **`RPPS_INCLUDE_CATEGORIES_HINT` compressé** de ~140 à ~50 mots
    (5 consommateurs bénéficiaires, bonus pour les tools non touchés
    `rpps_dans_etablissement` + `densite_professionnels_sante`).
  - **`inputSchema.precise_only.description` ne re-documente plus la
    sémantique du tool** (anti-drift inter-edits) — 1 ligne pointant la
    description du tool. Le marqueur `V0.12.0 —` parasite retiré.
  - **`rpps_dans_etablissement` documente coords:null** + pointe le pivot
    `etablissement_by_finess` (ferme l'asymétrie LLM des 5 tools RPPS).
  - Markdown unifié : backticks pour identifiants techniques, ASCII pour
    exemples de prose (suppression des `« »` français en doc technique).
  - Suppression des `(V0.12.0)` parasites dans les prose LLM-facing
    (sans intérêt pour un caller, marqueurs internes seulement).
- **`RawRppsRow.geo_precision` réutilise `PerResultGeoPrecision`** (cohérent
  avec V0.12.0, source unique de vérité).

### Added

- **Tests régression renforcés** :
  - Assertion `precise_only.description` durcie : passe de regex tautologique
    (`/centroide commune|distance_km/i` matchait n'importe quoi grâce à
    l'alternation et l'accent manquant) à 4 assertions structurelles
    (verbe d'exclusion, `centro[iï]de commune`, `distance_km`,
    `défaut false`) + borne anti-rebond drift (<300 chars).
  - Nouveau test direct sur la constante `RPPS_GEO_PRECISION_HINT` :
    verrouille les 3 valeurs canoniques + la nuance `~3 km` centroïde
    présentes dans les 3 callsites. Ferme la classe « régression de la
    constante propagée silencieusement aux 3 consommateurs ».
  - Nouveau test sur `rpps_dans_etablissement` : verrouille la note
    `coords/distance_km = null` + le pointeur `etablissement_by_finess`.
    Sans cette assertion, un dev qui simplifie la description en futur
    edit pourrait retirer la ligne et casser l'asymétrie LLM
    silencieusement.
- **`.gitignore` allowlist `.claude/*`** au lieu d'entry-par-entry —
  évite N commits `.gitignore` futurs à chaque nouveau fichier généré
  par le harness Claude Code (settings.local, scheduled_tasks.lock,
  cache/, transcripts/…). Exceptions explicites possibles via
  `!.claude/<chemin>` (note dans le commentaire : parent + fichier requis
  pour les sous-dossiers).

### Tests

- **1 191 tests verts** (était 1 189 V0.12.0). +2 nouveaux régression :
  garde-fou constante `RPPS_GEO_PRECISION_HINT`, garde-fou
  `rpps_dans_etablissement` coords:null.

### Discipline post-fix

Cycle complet appliqué sur ce refactor pourtant léger (4 commits) :
- /simplify (3 agents reuse/quality/efficiency en parallèle) : 4 H + 4 M
  + 4 L appliqués (commit `bc58938`).
- /review Passe 1 (3 agents code-reviewer + silent-failure-hunter +
  code-simplifier) : 2 H + 3 S, fixes appliqués (commit `92a6022`).
- /review Passe 2 (2 agents) : GO unanime + 1 S de polissage gitignore
  (commit `<this>`).
- 4 commits cumulés, traçabilité fine.

### Migration notes (op)

Aucune migration SQL (refactor strings uniquement). Aucune action prod
requise au-delà du redéploiement Vercel automatique sur push main.

## [0.12.0] — 2026-05-20

### Added

- **`geo_precision` exposée par-résultat sur 4 RPC RPPS + paramètre
  `precise_only` pour ne renvoyer que les PS géolocalisés précisément.**
  La précision conquise par la PR #23 (FINESS join, V0.10.x) et le `ban_join`
  keyset (V0.11.0) était calculée en DB mais JETÉE à la sortie : le mapping
  TS `toResult` (`src/sante/rpps-db.ts:719`) hardcodait `geo_precision:
  "centroide_commune"` pour TOUS les PS, même les ~68,5 % géolocalisés
  précisément (BAN rue/bâtiment ou FINESS site). L'audit factuel produit
  2026-05-20 a établi : 3 tools renvoyaient cette valeur hardcodée, 2
  descriptions publiques contredisaient la réalité produit (« tous les PS
  d'une même commune ont la MÊME `distance_km` » — faux pour les ~68,5 %
  `finess_join`/`ban_address`).
  - 4 RPC élargies pour propager `geo_precision` ∈ {`adresse`,
    `etablissement_finess`, `centroide_commune`} :
    - `rpps_in_radius` (V0.11.0 déjà étendue via `20260516T050000`).
    - `rpps_search_by_name` — migration `20260520T110000`.
    - `rpps_par_specialite_dept` — migration `20260520T120000`.
    - `rpps_lookup_by_id` — migration `20260520T130000`.
    Mapping `CASE WHEN geom_source` IDENTIQUE sur les 4, gardé par
    `scripts/ingest/rpps-geo-precision-mapping-parity.test.ts` (5 tests
    structurels sans DB, pattern aligné sur `ban-eligibility-predicate-parity`).
  - Type TS `PerResultGeoPrecision` élargi aux 3 valeurs, mapping `toResult`
    lit `row.geo_precision` au lieu de hardcoder (fallback OMISSION, jamais
    `centroide_commune` silencieux qui masquerait une régression DB).
  - Nouveau alias metadata `centroide_commune_ans_mixte` (`src/core/query-metadata.ts`)
    avec note explicite « précision MIXTE par-résultat, lire `geo_precision`
    PAR PS ». Note nuancée injectée à `radius_km < 3 km` qui pointe
    `precise_only` plutôt que la note Ameli générique (cette dernière
    affirme à tort « TOUS les PS d'une commune en bloc » — faux pour la
    branche précise hybride).
- **Param `precise_only: boolean` sur `professionnels_rpps_in_radius`.**
  Migration `20260520T100000_rpps_in_radius_precise_only.sql` ajoute
  `p_precise_only BOOLEAN DEFAULT FALSE`. Quand `true`, la CTE centroïde
  commune est entièrement court-circuitée (`WHERE NOT p_precise_only`),
  aucun PS au centroïde n'est inclus, le tri est 100 % par distance exacte
  BAN/FINESS. La sentinelle P0002 matview vide est sautée puisque la
  branche précise ne dépend pas de la matview. Quand `false` (défaut),
  contrat V0.11.0 préservé BYTE-pour-byte. Cas d'usage typique : rayons
  courts (<3 km), classement intra-commune fiable, « médecins à <500 m
  d'une adresse ». Trade-off documenté : ~31,5 % de PS invisibles en
  `precise_only=true`.
- **Descriptions LLM des 4 tools RPPS réécrites.** Mentionnent
  explicitement les 3 valeurs `geo_precision`, la part de précision
  conquise (~68,5 %), le paramètre `precise_only` et la nuance
  intra-commune (qui reste pertinente uniquement pour la branche
  centroïde résiduelle en mode hybride par défaut).
- **Garde runtime côté lib `toResult`** : `assertGeoPrecision(row)` throw
  bruyamment si la RPC renvoie une valeur hors set canonique (drift RPC =
  contract violation, jamais silencieux). `warnIfAnomalous(row, coords)`
  warn explicitement si la RPC émet une `geo_precision` sur un PS sans
  coordonnées exploitables (invariant amont violé observable, plus mangé
  sans signal). Couvre les 2 cas (geom null ET coordinates malformé).
- **Note metadata explicite quand `precise_only=true && count=0`** :
  distingue zone désertique légitime d'une régression GiST partielle (cf.
  CLAUDE.md gotcha `rpps-in-radius-57014-partial-gist-decouple`) — le LLM
  peut alors suggérer le mode hybride au user.

### Changed

- `RawRppsRow` gagne `geo_precision?: PerResultGeoPrecision | null` (additif,
  non breaking) — réutilise le type pour éviter une 2e source de vérité.
- Test régression B5 (`api/tools.test.ts`) réécrit pour V0.12.0 — verrouille
  les 3 valeurs canoniques + la narration `precise_only` (pas juste le mot)
  + le taux `31,5 %` (sentinelle anti-régression de la description).
- `centroide_commune_ans` (alias V0.10.x) marqué `@deprecated` — plus aucune
  RPC ne le produit, conservé pour rétrocompat de clients qui auraient
  caché la string `query_metadata.geo_precision`.
- Handler `professionnels_rpps_in_radius` utilise désormais
  `coerceBoolean(args.precise_only, "precise_only")` (pattern dominant du
  fichier : un client JSON-RPC stringifiant `"true"` est correctement
  reconnu ; `"yes"` throw `RangeError` actionnable plutôt que retomber
  silencieusement en hybride).
- Lib publique `getRppsInRadius` validate `typeof input.preciseOnly`
  (cohérent avec `validateCoords`/`validateRadiusKm`) — protection caller
  npm hors MCP qui n'a pas le filet `coerceBoolean`.

### Tests

- 1 189 tests passent (était 1 159 V0.11.0). +30 tests dédiés à V0.12.0 :
  - 5 dans `rpps-db.test.ts` — propagation 3 valeurs, omission contrôlée
    quand RPC ne renvoie pas la colonne (anti-hardcode), propagation
    param `preciseOnly` true/false strict, contract violation runtime,
    warn invariant amont, note metadata 0 résultats, garde boundary lib.
  - 6 dans `tools.test.ts` — descriptions 4 tools, schema `precise_only`,
    narration utile asserée, taux 31,5 %, boundary MCP `"yes"` → throw.
  - 6 dans `query-metadata.test.ts` — note Ameli pure vs RPPS mixte
    nuancée, seuil exact 3 km, alias mixte propagé.
  - 5 dans `rpps-geo-precision-mapping-parity.test.ts` (nouveau guard
    structurel) — verrouille byte-identique le mapping `geom_source →
    geo_precision` sur les 4 RPC + le hardcode `'centroide_commune'::text`
    de la branche centroïde de `rpps_in_radius`, regex LARGE sur source
    ET valeur (filet contre l'ajout silencieux d'un 4e `geom_source`).

### Migration notes (op)

- Les 4 migrations sont au format T (`YYYYMMDDTHHMMSS_*.sql`). Pattern
  documenté du projet : application prod **manuelle** via SQL Editor
  Supabase (la CLI `supabase db reset` les skip côté local — cf.
  `ban-geocode-parity.integration.test.ts:311`). Ordre d'application :
  `T100000` (rpps_in_radius précise_only) → `T110000` (search_by_name)
  → `T120000` (par_specialite_dept) → `T130000` (lookup_by_id).
- DROP+CREATE obligatoire sur les 4 RPC (RETURNS TABLE change, +1 colonne
  `geo_precision`) — ERROR Postgres `42P13` sinon. Les `GRANT EXECUTE TO
  anon` sont re-posés dans chaque migration (DROP les révoque).
- Aucun changement de matview ni d'index. Pas de bombe OID (toutes les
  matviews sont reconstruites post-swap, pas refresh-only — V0.11.0).

## [0.11.0] — 2026-05-20

### Added

- **Phase 1 mesure du delta BAN mensuel (brique observabilité pré-automatisation).**
  Nouvelle RPC `rpps_measure_ban_to_geocode(p_source_table)` retournant 2
  comptages atomiques (en 1 passe planner via `count(*)` + `count(*) FILTER`) :
  (a) `eligible_distinct` = adresses distinctes éligibles BAN dans la source
  whitelistée, (b) `to_geocode_distinct` = sous-ensemble NON encore résolu/capé
  dans `geocoded_addresses`. Appelée par `scripts/ingest/rpps.ts` entre
  l'enrichment FINESS (5b) et `ban_join` (5c), **best-effort** : un échec
  (timeout, RPC absente, contrat cassé) → `console.warn` + log NULL dans
  `ingest_log` + run continue (Phase 1 = observabilité, JAMAIS gating). 2
  colonnes `INTEGER` nullable ajoutées à `ingest_log` (`ban_eligible_distinct`,
  `ban_to_geocode_distinct`). Pattern aligné sur `rpps_count_ban_eligible_rows`
  (SECURITY DEFINER + REVOKE FROM PUBLIC + whitelist CASE source_table +
  `SET statement_timeout='55s'` sous cap passerelle PostgREST 60s). Garde-fous
  étendus : `ban-eligibility-predicate-parity` 7e site (le prédicat de la
  mesure DOIT rester byte-identique aux 6 autres — sinon la mesure
  dimensionne Phase 2 sur un set différent de celui que `ban_join` traite),
  `enrichment-statement-timeout` 2 nouveaux tests anti-drift. Discipline
  complète : /simplify 3 agents (4 fixes), /review Passe 1 (3 agents, 4
  corrections), /review Passe 2 (2 agents, GO unanime). 1165 tests verts.
  But : permettre de dimensionner la future Phase 2 (automatisation du
  re-géocodage récurrent) sur le **vrai chiffre prod du delta mensuel** au
  bout d'1-2 cycles, en respectant « prouver par la prod avant de coder ».

### Fixed

- **Acceptation BAN par PRÉCISION au lieu d'un gate binaire 0,7 —
  ~34k adresses récupérables, prouvé prod.** Cause-racine vérifiée
  (code + 500 rejetées re-géocodées + doc BAN) : `ban-bulk-client.ts`
  n'acceptait un géocodage que si `result_score ≥ 0,7` ET
  `result_type ∈ {housenumber, street}` ; tout le reste → `accepted=false`,
  coords mises à NULL par `ban-backfill.mjs`, et ~40k médecins retombaient
  au centroïde commune (~3 km) alors que la BAN renvoyait un point
  rue/bâtiment CORRECT (81 % des rejetées ont des coords ; ~90 % des
  `housenumber` 0,5–0,7 sont le bon bâtiment — score bas = abréviations
  RPPS `R`/`BD`/`AV` + accents, PAS une mauvaise localisation). `result_type`
  est la garantie de précision géographique ; `result_score` n'est qu'une
  confiance fuzzy-match. Règle produit : un point rue/lieu-dit est
  STRICTEMENT meilleur que le centroïde commune. Fix : seuil
  `BAN_ACCEPT_SCORE` 0,7 → **0,5** (`scripts/ban-backfill.mjs`) +
  acceptation `type ∈ {housenumber, street, locality}` (`municipality`
  exclu = aucun gain vs centroïde) dans `src/core/ban-bulk-client.ts`.
  Recovery cache-only prouvée prod : **66 % d'acceptation** sur les
  rejetées (vs 0 % avant), cache `geocoded_addresses` re-rempli ; le
  `ban_join` du cron mensuel posera ces coords (écriture cache-only, hors
  swap, idempotent — aucune écriture `rpps` hors cron). Garde-fou test
  `ban-bulk-client.test.ts` (housenumber|street|locality acceptés ≥ seuil,
  `municipality` rejeté). L'ancien commentaire « JAMAIS 0.5 » (leçon
  audit-P2) valait pour l'accept binaire-précis ; ici la sémantique est
  « upgrade vs centroïde », documentée inline.

### Added

- **Levier `force` (Option B) — ré-ingestion RPPS forcée malgré checksum
  identique.** Input booléen typé `force` du `workflow_dispatch` de
  `ingest-rpps.yml` → env `FORCE_REINGEST` → helper pur
  `isForceReingestEnv` (accepte `"1"`/`"true"`, trim, casse-insensible ;
  tout le reste = pas de forçage, échec sûr) → 5ᵉ param `force` de
  `shortCircuitIfSameChecksum` (chokepoint partagé ; early-return AVANT
  tout I/O, audit intact ; opt-in RPPS uniquement, 3 autres sources
  inchangées). But : réappliquer en prod le cache BAN géocodé (266 049
  adresses acceptées) jamais posé, le fichier ANS n'ayant pas changé
  (court-circuit SHA256 sinon permanent). Garde-fou : test `it.each`
  10 cas verrouillant le contrat de la var d'env ; commentaire YAML
  durci interdisant `github.event.inputs.force` (stringifie → `"false"`
  truthy → force à chaque cron). Backlog connu (hors-scope, non
  bloquant) : pas de marqueur `forced` distinct en `ingest_log` — un run
  forcé sur source identique se loggue comme un run complet normal ;
  l'opérateur le voit via le `console.warn` mais pas l'analyste DB.

### Fixed

- **Bombe OID matview Ameli — dette P1 close (symétrique du fix RPPS).**
  `ameli_nomenclature_stats` (`FROM annuaire_ameli`) + `REFRESH`-only
  post-swap suivait l'OID (désync 1er cron) puis subissait le `DROP CASCADE`
  du 2e swap → `lister_specialites_ameli`/`lister_types_ps_ameli` down
  masqué en `partial`. Ameli étant HEBDO, le risque était réel (non masqué
  durablement par `shortCircuitIfSameChecksum`). Réplication 1:1 du patron
  prouvé prod `ingest_rebuild_rpps_matviews` : nouvelle RPC
  `ingest_rebuild_ameli_matviews` (migration `20260519T200000`,
  build-new + RENAME atomique, `FROM annuaire_ameli` résolu PAR NOM ;
  SELECT + UNIQUE INDEX verbatim de la matview canonique `20260515T020100`).
  `refreshAmeliMatviews`→`rebuildAmeliMatviews` (transitoire→`partial` sans
  throw ; structurel→throw LOUD, durcit l'ancien `42P01` avalé). DROP sans
  CASCADE prouvé prod (les 2 RPC `LANGUAGE sql` ≠ dépendance catalogue).
  Garde-fou `ameli-matview-rebuild.test.ts` + `staging-parity` adapté.
  `/simplify` + `/review` P1+P2 = RAS (réplication patron prouvé).
- **Régression PROUVÉE prod `rpps_in_radius` 57014 en commune dense
  (hotfix + durabilité).** La fonction hybride `rpps_in_radius` (CTE
  `precise` filtrée `geom_source IN ('finess_join','ban_address')`) exige
  le GiST PARTIEL `rpps_geog_precise_gist`. Le désamorçage du timeout cron
  (`20260518T140000`) recopiait verbatim la def `main` de
  `ingest_create_rpps_staging` créant le GiST **global**
  `rpps_staging_geog_gist` → au 1er swap, le RENAME revertait
  `rpps_geog_precise_gist` → `rpps_geog_gist` global, et la CTE `precise`
  scannait alors tout le cluster co-localisé `commune_centroid` (Paris
  1 km : 77 381 lignes dont 76 940 jetées en Filter pour 225 résultats)
  → SQLSTATE 57014. Deux firefights concurrents (BAN-rearm vs
  désamorçage cron) avaient découplé la fonction hybride de son index
  compagnon. **Hotfix prod 2026-05-19** : `DROP INDEX rpps_geog_gist` +
  `CREATE INDEX rpps_geog_precise_gist ... WHERE geom_source IN
  ('finess_join','ban_address')` (transaction atomique, vérifié : Paris
  1 km / 10 km sans filtre → OK).
- **Durabilité : migration `20260519T160000_rpps_staging_geog_precise_gist`**
  — `ingest_create_rpps_staging` (recopie VERBATIM de `20260518T140000`,
  SEULE diff intentionnelle) crée désormais `rpps_staging_geog_precise_gist`
  (GiST partiel, prédicat byte-identique RPC ↔ `20260516T050000` ↔
  garde-fou) au lieu du GiST global. Au swap, `ingest_atomic_swap` le
  renomme `rpps_geog_precise_gist` → le fix d'index survit au cron mensuel.
  À appliquer manuellement en prod (naming `YYYYMMDDThhmmss`, sauté par la
  CLI Supabase).

### Changed

- **Refonte BAN → `ban_join` (pose ensembliste keyset, prouvée prod).** Le
  step BAN du cron RPPS (build d'index Unicode-lourd via RPC PostgREST +
  géocodage API) était **structurellement impossible** : Supabase plafonne
  tout appel Client API à 60 s en dur (réfuté prod run #26087010166). Le
  cache `geocoded_addresses` (266 049 adresses) étant rempli hors cron
  (`ban-backfill.mjs`, inchangé), il devient « une table à joindre » comme
  FINESS. Nouvelle RPC `ingest_apply_rpps_ban_join_batch(p_after, p_limit)`
  (migration `20260519T180000`, `statement_timeout='55s'`) : `UPDATE
  rpps_staging ⟕ geocoded_addresses` sur la clé d'adresse normalisée,
  **piloté curseur keyset** (jamais sentinelle — prouvé prod : sentinelle =
  re-scan quadratique → 57014 fin de parcours ; keyset = ~4,8 s/lot
  constant, ~11 min linéaire). Helper générique `runKeysetRpc`
  (`shared.ts`, garde de non-progression + anti-hang). Steps 5c/5d/5e
  supprimés du cron ; `runBanGeocodeStep` + 8 constantes/imports BAN
  supprimés. Garde-fous parité étendus à `ban_join` (6ᵉ site prédicat,
  expression via WRAPPER, `statement_timeout` ≤55 s) + test d'intégration
  DB locale (HIT/MISS/non-éligible/idempotence). Hors scope (décidé PO) :
  `ban-backfill.mjs` inchangé ; automatisation backfill = feature
  ultérieure (dette tracée : dépend des index BAN sur `rpps`). Spec/plan :
  `docs/plans/2026-05-19-ban-join-{design,implementation-plan}.md`.
- **Garde-fou `scripts/ingest/staging-parity.test.ts` durci** (le guard
  `indexColumnLists` historique était AVEUGLE : global et partiel
  normalisent à la même liste de colonnes `geog`). Nouvelle assertion
  forme POSITIVE sur CHAQUE GiST `rpps_staging(geog)` (exige le prédicat
  partiel) — résiste à `IF NOT EXISTS` / `public.` / `WITH (...)` /
  coexistence partiel+global ; parité consommateur croisée vs
  `rpps_in_radius` ; lecteur STRICT tag-aware
  `latestFunctionBody(..., {stripComments:true})` du module (ferme les
  faux VERT « prédicat en commentaire inline » et « def future `$tag$` →
  corps mort »).


**Ré-armement du géocodage BAN sur le socle stabilisé (fix A+B+C `0.10.9`).
Les 2 index BAN ne sont plus créés dans `ingest_create_rpps_staging` (cause
du rallongement du run) ni post-swap sur la table servie, mais par une RPC
dédiée `ingest_build_rpps_staging_ban_indexes()` exécutée APRÈS l'enrichment
FINESS et AVANT le swap, sur `rpps_staging` (qui ne sert aucune lecture prod
→ `CREATE INDEX` bloquant classique sans impact). Les index voyagent dans
`rpps` via le RENAME du swap ; reconstruits à chaque cron. Doctrine
PostgreSQL « Populating a Database » (indexer APRÈS le chargement). Branche
`feat/rpps-ban-rearm` (re-port chirurgical depuis `main`, PAS un merge de la
branche bombée). Cache `geocoded_addresses` (266 049 adresses) réutilisé,
jamais re-géocodé.**

### Added

- **RPC `ingest_build_rpps_staging_ban_indexes()`** (`SECURITY DEFINER`,
  `SET statement_timeout='10min'`, migration `20260519T100000`) : crée les 2
  index fonctionnels partiels BAN (`rpps_staging_ban_eligible_normkey_idx`
  clé-seule + `..._id_idx` composite) sur `rpps_staging`, expression
  `rpps_address_key_for_index(adresse, code_postal, code_insee)` + prédicat
  d'éligibilité byte-identiques à la RPC skip-scan / au count / à
  `ingest_apply_rpps_ban_geocoding_batch` (parité gardée). JAMAIS
  `CONCURRENTLY` (table non servie ; interdit en plpgsql).
- **Étape BAN ré-injectée dans le cron RPPS** (`scripts/ingest/rpps.ts`) :
  séquence `analyze → enrichment → build_ban_indexes (fail-loud) →
  re-analyze → runBanGeocodeStep('rpps_staging') (best-effort) → swap →
  rebuildMatviews`. Les positions précises (`geom_source='ban_address'`)
  voyagent dans `rpps` au swap et sont capturées par la reconstruction des
  matviews.

### Changed

- **`ingest_create_rpps_staging` ne crée plus AUCUN index BAN** dans les
  migrations `20260517T120000` / `20260517T130000` (corps remplacé par la
  def canonique BAN-free `main`, byte-identique à `20260518T140000`) :
  ré-appliquer ces migrations ne peut plus ré-introduire la bombe 57014.
  Formes `CREATE INDEX … ON rpps` autonomes « CI/local » retirées.
- `scripts/ingest/migration-sql.ts` : module union (familles BAN stricte +
  ingestion lâche) ; `latestFunctionBody` de `main` renommé
  `latestFunctionBodyLoose` (les deux contrats coexistent volontairement).
- **Bornes anti-hang sur le cron RPPS non surveillé** (durcissement /review) :
  les RPC fail-loud 5a/5c/5d (`ingest_analyze_rpps_staging`,
  `ingest_build_rpps_staging_ban_indexes`) et l'application batch step 7
  (`runBatchedRpc`/`ingest_apply_rpps_ban_geocoding_batch`) sont désormais
  bornées par `withTimeout` (un socket figé pendait sinon jusqu'au kill
  GitHub Actions, sans `partial` ni `ingest_log`). Un dépassement →
  `IngestError` fail-loud (5a/5c/5d, tue le run avec trace) ou `partial`
  best-effort (step 7). Helpers partagés `src/core/with-timeout.ts` +
  `src/core/parse-rpc-count.ts` (dédup des jumeaux `rpps.ts`↔`ban-backfill.mjs`).


**Remédiation crise cron RPPS mensuel : 3 correctifs CONJOINTS (A+B+C)
prouvés prod. A (désamorçage index BAN) + B (robustesse matview/swap) +
C (statement_timeout fonction + ANALYZE post-COPY). Le cron de validation
A+B (run #26046475566) a RÉFUTÉ l'hypothèse « index BAN = cause du 57014 » :
même échec, prouvant une cause-racine distincte (budget 8s hérité +
absence d'ANALYZE). Les 3 s'appliquent ensemble (jamais l'un sans les
autres : désamorcer un défaut refait réussir le cron et arme les suivants).**

### Fixed

- **Désamorçage timeout 57014 du cron RPPS mensuel.** Le GATE de la feature
  BAN (branche non mergée) avait, en s'appliquant manuellement en prod,
  remplacé `ingest_create_rpps_staging` par un superset créant 2 index
  fonctionnels BAN Unicode-lourds (`rpps_staging_ban_eligible_normkey_idx`
  / `..._id_idx`). L'UPDATE de masse `ingest_apply_rpps_finess_enrichment_
  batch` recalcule alors la normalisation Unicode par ligne updatée × ~1,8 M
  → `statement_timeout` (SQLSTATE 57014) en phase `validate`, AVANT le swap
  atomique (données `rpps` intactes mais cron mensuel cassé « tout seul »
  chaque mois). Prouvé : run GitHub Actions #26029698016. Fix : migration
  `20260518T140000` = `CREATE OR REPLACE ingest_create_rpps_staging`,
  recopie VERBATIM de la dernière définition `main` (`20260516T020000`,
  dette #3), sans les 2 index BAN. + `DROP INDEX CONCURRENTLY` des 2 index
  BAN sur la table `rpps` (hors migration, non transactionnel).
- **Robustesse matviews RPPS au swap atomique (défaut OID).** Les 3 matviews
  `rpps_savoir_faire_stats` / `rpps_count_stats` / `rpps_commune_centroids`,
  définies `FROM rpps`, suivent l'**OID** de la table. La rotation par
  RENAME de `ingest_atomic_swap` + un post-swap REFRESH-only
  (`ingest_refresh_matview`) ⇒ 1er cron réussi : matviews désynchronisées
  silencieusement (données périmées servies par `rpps_in_radius` /
  `densite_professionnels_sante` / `lister_specialites_medicales`,
  status `success`) ; 2e cron : `DROP ... _previous_OLD CASCADE` les
  DÉTRUIT → `42P01` avalé en `partial`, tools santé DOWN. Jamais exercé
  (0 cron RPPS réussi depuis le 9 mai), réveillé par le désamorçage
  ci-dessus. Fix : migration `20260518T150000` = `ingest_rebuild_rpps_
  matviews` qui RECONSTRUIT les 3 matviews post-swap (build-new
  `<m>_rebuild` peuplée + index + `GRANT` puis `DROP <m>` + `RENAME`
  atomique, 1 transaction PL/pgSQL → MVCC, fenêtre nulle pour les
  lecteurs) ; `CREATE ... FROM rpps` résout la table PAR NOM (= la
  nouvelle) → corrige À LA FOIS la désync (1er cron) et la destruction
  (2e cron), et répare un état déjà dégradé (`DROP ... IF EXISTS`).
  `scripts/ingest/rpps.ts` : `refreshRppsMatviews` → `rebuildRppsMatviews`,
  contrat d'erreur DURCI (transitoire {55P03, 40P01, 57014, 53300} →
  `partial` sans throw, l'ancienne matview survit par rollback ;
  structurel / 42P01 / code absent → throw `IngestError` → `failed` +
  `process.exit(1)`, fin de l'avalement silencieux). Garde-fous : nouveau
  `scripts/ingest/rpps-matview-rebuild.test.ts` (reconstruction + parité
  DDL anti-drift) ; helpers de parsing migrations extraits dans
  `scripts/ingest/migration-sql.ts`. Défaut SYMÉTRIQUE
  `ameli_nomenclature_stats` identifié (masqué fortuitement par
  `shortCircuitIfSameChecksum`) → **backlog P1**, NON corrigé ici.
- **Cause-racine RÉELLE du timeout 57014 enrichment (le fix A seul s'est
  révélé insuffisant — prouvé prod).** Le cron de validation A+B
  (run #26046475566) a re-échoué EXACTEMENT pareil
  (`ingest_apply_rpps_finess_enrichment_batch` 57014, phase `validate`),
  réfutant l'inférence « index BAN = cause ». Cause prouvée par
  convergence (doc Supabase + `pg_roles` prod + `EXPLAIN ANALYZE`) :
  (1) le cron appelle l'enrichment via clé SERVICE_ROLE → PostgREST →
  rôle `service_role` dont `rolconfig` est NULL → il hérite du
  `statement_timeout` de `authenticator` = **8 s** ; or
  `ingest_apply_rpps_finess_enrichment_batch` (def `20260509T210000`,
  inchangée) **n'avait AUCUN `SET statement_timeout` fonction** — seule
  RPC longue du projet sans ; (2) **aucun `ANALYZE rpps_staging`** entre
  le bulk COPY (~2,24 M lignes, table fraîchement créée) et le 1er batch
  d'enrichment → planner sans statistiques → plan dégradé → un batch de
  10 K dépasse 8 s → 57014 déterministe. Les index BAN n'étaient qu'un
  **aggravant** (INSERT ralenti). Fix C (migration `20260518T160000`,
  CONJOINT avec A+B) : (C1) `CREATE OR REPLACE
  ingest_apply_rpps_finess_enrichment_batch`, corps **VERBATIM** de
  `20260509T210000` + `SET statement_timeout = '55s'` au niveau fonction
  (best practice Supabase ; `55s` < cap passerelle PostgREST ~60 s → un
  dérapage donne un 57014 propre/diagnosticable, pas un timeout
  passerelle opaque) ; (C2) RPC `ingest_analyze_rpps_staging`
  (`ANALYZE rpps_staging` + son propre `SET statement_timeout = '55s'`
  pour ne pas ré-hériter du 8 s racine), appelée par
  `scripts/ingest/rpps.ts` APRÈS le COPY et AVANT l'enrichment (échec →
  `IngestError` LOUD → `failed` + `exit(1)`). Garde-fou statique :
  `scripts/ingest/enrichment-statement-timeout.test.ts` (présence + valeur
  ≤ 55 s sur les 2 fonctions, corps verbatim anti-drift, ordre d'appel).

## [0.10.8] — 2026-05-16

**4e vague audit qualité claude.ai (stress test des 35 tools) : 7 corrections
de bugs réels (3 anomalies écartées : faux positifs / limites amont).**

### Fixed

- **A1 — `rpps_search_by_name` timeout (SQLSTATE 57014) sur nom commun sans
  `departement`.** Root cause : la RPC n'avait aucun `SET statement_timeout`
  (héritait du défaut bas du rôle `anon` ~3 s) ET le `LIMIT` s'appliquait
  APRÈS le calcul `similarity()` + top-N heapsort sur l'intégralité du
  candidate set trigram (des dizaines de milliers de lignes pour DUPONT/
  MARTIN sur 2,2 M). Le diagnostic externe « seq scan » était faux (l'index
  GIN est bien utilisé). Fix : migration `20260516T030000` — CTE qui cape le
  candidate set (`LIMIT 2000`) AVANT similarity/tri + `SET statement_timeout
  = '10s'` explicite (pattern canonique repo, cf. `rpps_in_radius`). Le
  wrapper TS mappe un 57014 résiduel en `RangeError` actionnable (JSON-RPC
  `-32602` « affiner avec departement=/prenom= » au lieu d'un `-32603`
  opaque), loggé avant le throw (panne DB réelle restant grep-able). Note
  metadata : sur nom très commun sans filtre, résultat = échantillon
  plafonné non exhaustif (à affiner).
- **A2/A4 — filtre `radius_km` silencieusement inopérant sous la résolution
  centroïde commune.** `professionnels_in_radius` / `professionnels_rpps_in
  _radius` / `centres_sante_in_radius` ont des coordonnées au centroïde
  commune : un `radius_km` < ~3 km soit retourne TOUTE la commune
  (`distance_km≈0` non discriminant), soit 0 résultat (centroïde hors rayon
  = FAUX négatif, pas un désert médical), sans aucun avertissement. Ajout
  d'une note `query_metadata` conditionnelle (`radius_km <
  CENTROIDE_COMMUNE_RESOLUTION_KM`) explicitant le piège dans les deux sens.
  Pas de clamp silencieux du rayon (principe repo).
- **A3 — `population_par_commune` sur arrondissement PLM (75101…) : message
  générique inutile.** Le garde-fou PLM (`parentCommuneInsee`/`plmDept`,
  source unique `commune-index`) existait mais n'était pas branché ici.
  Désormais un code arrondissement renvoie un `lookupNotFound` explicite
  orientant vers la commune-mère (75056/69123/13055) ou
  `population_par_departement`. La commune-mère reste un code valide.
- **A5 — `compare_adresse_cnam_vs_finess` : faux `divergent_after_
  normalization` sur simple abréviation de voie** (« 3 R THENARD » vs « 3
  RUE THENARD » = même adresse). Nouveau statut
  `match_after_abbreviation_normalization` via une expansion d'abréviations
  FR (R/RUE, BD/BOULEVARD, AV/AVENUE…) LOCALE au tool — `normalizeForCompare`
  partagé (cross-source/siret/coverage/geocode) n'est volontairement PAS
  modifié (blast radius scoring).
- **A8 — libellé secteur conventionnel Ameli trompeur** : le CSV CNAM
  étiquette le code « 3 » (Secteur 2 + droit permanent à dépassement) sous
  le même libellé « Secteur 2 » que le code « 2 ». Helper
  `clarifySecteurLibelle` (même discipline drift-detection que
  `clarifyTypePsLibelle` : ne réécrit pas une source qui a drifté) appliqué
  à la restitution → « Secteur 2 + droit permanent à dépassement (S2+DP) ».
- **A9 — doc `population_par_departement` mensongère sur Mayotte (976)** :
  la docstring annonçait « DOM 971-976 » mais 976 est absent de
  DS_POPULATIONS_REFERENCE → 404 INSEE Melodi non géré (le catch ne traitait
  que 400 → `throw` brut). Docstring corrigée + catch étendu `400 || 404` →
  `lookupNotFound` (absence de donnée, pas une panne).
- **A10 — `reverse_geocode` hors couverture (ex. New York) → `null`
  silencieux.** Description du tool documentée (couverture France
  métropolitaine + DOM, `null` = absence, pas erreur) + `console.warn`
  agrégé serveur quand l'IGN ne renvoie aucune feature (parallèle au warn
  `usableGeocodeResults`). Pas de migration vers `LookupResult` (breaking,
  la famille géo a sa propre convention `confidence_low`/`match_partial`).

### Internal

- Constante `PG_STATEMENT_TIMEOUT` (`db-helpers`) — fin du littéral SQLSTATE
  « 57014 » dispersé (boundary lib + tests).
- `isSubCommuneRadius` type guard (`query-metadata`) — prédicat nommé pour
  la note radius sous-commune.

**Anomalies écartées (pas des bugs réels)** : A6
(`entreprise_by_siren("999999999")` payload creux — SIREN synthétique de
test ; les SIREN diffusion-partielle sont absents de DINUM, jamais
`found:true` creux) ; A7 (PS RPPS `coords:null` non flaggés — donnée amont
légitime, visible par site, pas un bug) ; A11 (libellés FINESS tronqués —
déjà documenté, code fidèle à DREES amont).

## [0.10.7] — 2026-05-16

**3e vague audit qualité claude.ai (test des 35 tools) : 3 corrections +
solde des dettes techniques backlog.**

### Changed

- **BREAKING (mineur, OSS pré-1.0) — P1 : `raison_sociale` déplacé de
  `AmeliResult.identite` vers `AmeliResult.adresse`.** La raison sociale est
  un attribut de SITE (la structure d'exercice), pas d'identité : un
  praticien exerçant sous deux raisons sociales était scindé en deux entrées
  par `dedupe_by_ps` (`professionnels_par_specialite_dept`,
  `professionnels_in_radius`) au lieu d'être regroupé en une personne avec
  `sites[]`. `raison_sociale` est désormais sous `adresse` (donc présent par
  site dans chaque entrée de `sites[]`) et retiré de la clé de déduplication
  (clé = nom + prénom + civilité + spécialité + type PS). La sortie des tools
  Ameli porte donc `adresse.raison_sociale` au lieu de `identite.raison_sociale`.
  La suggestion d'exposer un `rpps_id` joignable n'est PAS retenue : la source
  Annuaire Ameli ne porte aucun identifiant PS pérenne (cross-référencer ANS
  RPPS côté caller).

### Fixed

- **P2 : `geocode_adresse` — seuil `confidence_low` par type de match IGN
  + flag `match_partial`.** Un seuil global unique (0,5) laissait passer des
  faux `housenumber` plausibles (l'IGN substitue une autre voie au même
  numéro avec un score ~0,55-0,65 présenté comme fiable). Seuils désormais
  propres au type : `housenumber` 0,7, `street`/`locality` 0,6,
  `municipality`/inconnu 0,5. Nouveau champ `match_partial` (Dice < 0,7 entre
  l'adresse demandée normalisée et le libellé IGN) : capte le « score
  correct mais l'IGN a répondu une AUTRE adresse ». Conservateur par
  construction (query brute vs label complet) — à traiter comme « re-vérifier »,
  pas « erreur certaine ». Absent en géocodage inverse.
- **P3 : message d'erreur amont actionnable + retry des réponses non-JSON
  transitoires.** Une `HttpError` (502/503 geo.api.gouv.fr, INSEE…) remontait
  en `-32603` avec un message opaque : le caller ne pouvait pas distinguer
  « bug serveur » de « dépendance amont transitoire, réessaie ». Le message
  caller-facing expose désormais le HOST + le STATUT amont (infrastructure
  publique, ni la query — input du caller — ni le body ne fuient ; détail
  complet préservé côté Sentry). Une `SyntaxError` JSON (page HTML d'erreur
  amont) est désormais RETRYÉE comme un 5xx (transitoire, bornée par
  `maxRetries`) au lieu d'échouer immédiatement.

### Internal (dette technique soldée, sans impact API)

- 5 call-sites manuels `expectRpcRows → slice → map` (`finess-db`,
  `ameli-db`, `rpps-db` ×3) migrés vers le helper partagé
  `buildListQueryResult` (source unique du contrat `QueryResult`).
- Boucle insert-staging + retry schema-cache miss (dupliquée à l'identique
  dans `finess.ts`/`ameli.ts`/`rpps.ts`/`cds.ts`) factorisée en
  `insertStagingBatchWithRetry` (`scripts/ingest/shared.ts`) — préserve la
  `cause` Supabase complète (FINESS la perdait), codes PGRST205/204 nommés.
- `normalizeForCompare`/`diceCoefficient` extraits vers `core/text-match.ts`
  (consommés par `sante/` ET `territoire/` — résout l'inversion de couche ;
  `address-match.ts` les ré-exporte, consommateurs historiques inchangés).
- Prédicat `isTransientHttpStatus` (`core/http.ts`) : source unique de la
  sémantique « 429/5xx = transitoire » (était dupliquée 3×).
- Filets de sécurité : test verrouillant l'invariant RPPS « geom NOT NULL
  ⟹ code_insee NOT NULL » (dont dépend le LATERAL early-stop de
  `rpps_in_radius`) ; test verrouillant qu'un échec de refresh
  `rpps_commune_centroids` bascule `last_attempt_status='partial'` en le
  nommant (pas de rayon figé silencieux).

## [0.10.6] — 2026-05-16

**Backlog Robustesse : 2 garde-fous anti-panne-silencieuse + nettoyage index
prod + bump CI Node 24.**

### Added

- **Dette #1 — validation nomenclature ANS au boundary.**
  `densite_professionnels_sante` avec un `profession_code` / `savoir_faire_code`
  inexistant — ou un code Ameli homographe (`specialite_code`/`type_ps_code`,
  nomenclature DISTINCTE) passé à un paramètre ANS — renvoyait `countPs:0` →
  densité 0 **silencieuse et indistinguable d'un vrai zéro** (faux « désert
  médical » plausible). La description MCP (audit B3) prévenait le LLM mais ne
  protégeait pas un caller programmatique npm. Nouveau garde-fou exécutable :
  RPC `rpps_nomenclature_exists` (valide les 2 codes contre la matview
  **non filtrée** `rpps_count_stats` = source réelle de `count_rpps` ;
  matview vide → `known=true` pour ne jamais bloquer un code valide) + helper
  lib `assertKnownRppsCodes` appelé dans `densiteProfessionnelsSante` AVANT
  les counts, **no-op (zéro I/O) si aucun code explicite fourni**. Code
  inconnu → `RangeError` (JSON-RPC `-32602`) orientant vers
  `lister_specialites_medicales`. Lève l'asymétrie historique (la densité
  throw déjà si population introuvable, jamais si code inconnu).

### Fixed

- **Dette #2 — `geocode` : coordonnées IGN dégradées propagées
  silencieusement.** `toGeocodeResult` déstructurait `feature.geometry
  .coordinates` sans validation → `lon/lat` `undefined` poussés dans `point`
  (même anti-pattern que le score, fix B1). Désormais validé via le helper
  partagé `parseCoordinates` ; une feature inexploitable est écartée
  (`toGeocodeResult` → `null`, `geocodeMany` filtre, `reverseGeocode` itère
  jusqu'au 1er candidat valide au lieu de prendre aveuglément `features[0]`).
  Warn `[france-data-mcp]` par feature + warn **agrégé** quand l'IGN renvoie
  des features mais qu'AUCUNE n'est exploitable (un résultat vide n'est alors
  PAS « adresse introuvable » : anomalie payload remontée, plus de
  mauvaise attribution côté caller type `coverage.ts`).

### Changed

- **Dette #3 (ops) — suppression de l'index `rpps_insee_idx (code_insee)`**
  rendu redondant par le composite `rpps_insee_id_idx (code_insee, id)`
  (V0.10.2). `DROP INDEX` prod + `ingest_create_rpps_staging` recréée en
  superset strict MOINS l'index mono-colonne (parité staging conservée :
  sans ça le swap mensuel le ré-introduisait). Garde-fou
  `scripts/ingest/staging-parity.test.ts` généralisé : `liveIndexColumnLists`
  honore désormais `DROP INDEX` PAR NOM (set prod *vivant* = creates − drops),
  regex de drop ancrée sur le `;` terminal pour qu'une prose de commentaire
  (« drop index X someday ») ne dé-tracke pas silencieusement un index vivant.
- **Dette #4 (infra) — bump GitHub Actions vers des runtimes Node 24.**
  `actions/checkout@v6`, `actions/setup-node@v6`, `pnpm/action-setup@v6`,
  `actions/github-script@v9`, `supabase/setup-cli@v2` sur les 6 workflows
  (le runtime Node 20 des actions était déprécié pour juin 2026).

## [0.10.5] — 2026-05-16

**2e vague audit qualité claude.ai (P1→P4, re-test post-0.10.4) : garde-fou
PLM, endpoint DINUM proximité, primitive divergence d'adresse CDS. 933 tests.**

### Changed

- **BREAKING (mineur, OSS pré-1.0) — P3 : `entreprises_in_radius` recherche
  de proximité.** La recherche géographique (`lat`+`lon`+`radiusKm`) utilise
  désormais l'endpoint DINUM dédié `/near_point` au lieu de `/search`
  (qui rejetait `lat/long/radius` en HTTP 400 — `q + lat/lon` était cassé).
  Conséquences : `naf + lat/lon` fonctionne **nativement** (plus de fallback
  reverseGeocode + Haversine + plafond 25/département) ; la sortie ne porte
  plus `fallback` ni `truncated_by_per_page` (pagination native DINUM) ;
  `q + lat/lon` et `codePostal|departement + lat/lon` lèvent une `RangeError`
  explicite (modes exclusifs, endpoints DINUM distincts) au lieu d'un 400
  opaque ou d'un résultat non géolocalisé silencieux. `searchByNafInRadius`
  (workaround désormais sans objet) supprimé.

### Fixed

- **P1+P2 — Paris/Lyon/Marseille : densité/panorama par commune.**
  `densite_professionnels_sante` et `panorama_sante_territoire` avec un code
  PLM (commune-mère 75056/69123/13055 OU arrondissement 75101-75120 etc.)
  renvoyaient soit une densité 0 silencieuse trompeuse (faux « désert
  médical »), soit une `RangeError` au message faux (« commune fusionnée »).
  Garde-fou `assertNotPlmCommune` (avant tout appel DB/Melodi) → `RangeError`
  explicite orientant vers `code_dept`. Détection PLM centralisée dans
  `plmDept` (territoire/commune-index, source unique). Exemples `code_insee`
  trompeurs (`"75108" Paris 8e`…) retirés des descriptions de
  `densite_professionnels_sante`, `panorama_sante_territoire`,
  `population_par_commune`.

### Added

- **P4 — `compare_adresse_cnam_vs_finess`** (tool + `compareAdresseCnamVsFiness`).
  Parallèle à `compare_raison_sociale_finess_vs_rpps` : compare l'adresse CNAM
  (centre de santé) vs FINESS DREES pour un même `num_finess`. Primitive
  brute, statut tri-état (`match` / `divergent_after_normalization` /
  `finess_absent`) + `score_dice` (`null` si non comparable, jamais `0`
  trompeur). Helper `buildAdresseLibelle` factorisé (address-match.ts).

## [0.10.4] — 2026-05-16

**Patch — corrections audit qualité externe claude.ai (B1→B10, 34 tools
testés) : code spécialité ANS faux, transparence géo, collision de
nomenclatures, verbosité, méthodologie, doc. 913 tests verts.**

### Fixed

- **B4 — `RPPS_SAVOIR_FAIRE.DERMATO_VENEREOLOGIE` était `SM26` (faux).**
  `SM26` = « Qualifié en Médecine Générale » (61 273 PS), PAS la dermato.
  Corrigé en `SM15` (« Dermatologie et vénéréologie », 7 594 PS) ; ajout
  `MEDECINE_GENERALE: "SM26"`. La description MCP `savoir_faire_code` de
  `densite_professionnels_sante` propageait l'erreur (un appel densité
  dermato avec `SM26` renvoyait l'effectif médecine générale, 8× faux,
  silencieusement). Valeurs vérifiées sur dump prod le 2026-05-15 via
  `lister_specialites_medicales`. Garde-fou : `rpps-types.test.ts`.

### Added

- **B1 — `GeocodeResult.confidence_low`** (booléen) : `true` quand
  `score < 0.5` (match douteux, souvent fallback rue/commune sans rapport).
  Calculé dans `toGeocodeResult` (couvre `geocode`/`geocodeMany`/
  `reverseGeocode`). Robuste à un `score` absent/`NaN` du payload IGN
  (`score?: number` typé honnête, `confidence_low: true` par prudence +
  `console.warn` préfixé — pas de faux négatif silencieux). Description MCP
  `geocode_adresse` enrichie (interprétation du score).
- **B5 — `geo_precision?: PerResultGeoPrecision`** par PS dans les résultats
  Ameli (`professionnels_in_radius`) et RPPS (`professionnels_rpps_in_radius`,
  etc.), présent quand `coords` non-null. Rappelle, au niveau de chaque PS,
  que `coords`/`distance_km` sont au centroïde commune : tous les PS d'une
  même commune ont la MÊME `distance_km` (ne discrimine pas un praticien).
  Type partagé dans `src/core/query-metadata.ts`. Descriptions MCP des 2
  tools radius explicitées.
- **B3 — `NOMENCLATURE_COLLISION_WARNING`** injecté dans les descriptions de
  `densite_professionnels_sante`, `professionnels_rpps_par_dept`,
  `professionnels_rpps_in_radius` : avertit que les codes Ameli
  (`specialite_code`/`type_ps_code`) et ANS (`profession_code`/
  `savoir_faire_code`) sont des nomenclatures DISTINCTES à valeurs
  numériques homographes (ex : `10` = Médecin ANS vs Neurochirurgien Ameli).

**Patch — corrections audit qualité externe (lot 3-4, B2/B6/B7/B8/B10) :
verbosité, méthodologie, doc.**

### Changed

- **BREAKING (mineur, OSS pré-1.0) — B2 : `lister_specialites_ameli`,
  `lister_types_ps_ameli`, `lister_specialites_medicales` sont paginés.**
  Param `limit` (défaut **50**, max 1000, triés par fréquence). Le contrat de
  sortie passe à `{ count, total, truncated, results }` : `count` = taille de
  l'échantillon renvoyé (était l'effectif total), `total` = effectif réel,
  `truncated` = il en reste. Un caller qui lisait `count` comme "nombre total
  de codes" doit lire `total`. `total` déclaré dans
  `QUERY_RESULT_OUTPUT_SCHEMA` (optionnel). Réduit ~6-10K tokens par appel.
- **B7 — `densite_professionnels_sante.methodologie` paramétrée.** Le champ
  reprenait toujours « médecins en activité régulière » même pour infirmiers
  /pharmaciens (copier-coller). Désormais interpolé selon `profession_code` /
  `savoir_faire_code` ; texte par défaut (médecin, méthodo DREES) inchangé.

### Added

- **B2 — `lister_types_ps_ameli` : param `include_specialites`** (défaut
  `true`). `false` remplace le sous-tableau `specialites_presentes` par
  `nb_specialites` (payload léger, ~6K tokens en moins).
- **`inspect_site` : param `historique_detail`** (défaut `true`). `false` =
  payload allégé (~7K tokens) : `historique` porte un `resume`
  (`sirets`, `periodes_total`, `sirets_en_erreur`) + pointeur vers
  `historique_etablissement` au lieu des timelines SIRENE complètes.
  `sirets_en_erreur` lève l'ambiguïté `periodes_total: 0` vs SIRENE
  injoignable.
- **B6 — note de troncature DREES** dans les descriptions de
  `etablissement_by_finess`, `etablissements_finess_in_radius`,
  `etablissements_finess_by_categorie` : `raison_sociale` est abrégée
  (~38 car.) en amont DREES — cross-check SIREN/SIRET pour le nom complet.

### Fixed

- **B8 — `rpps_search_by_name` : wording désambiguïsation.** La description
  conseillait à tort « utiliser `match_score` pour trier » alors que des
  homonymes exacts ont tous le même score ~1.0. Oriente désormais vers le
  filtre `departement`/`prénom` et explique `truncated`.
- **B10 — `data_freshness` : `inputSchema.additionalProperties: false`.**
  Le `properties: {}` vide ambigu pouvait gêner les clients LLM strict-mode.

## [0.10.3] — 2026-05-15

**Patch — fix ingestion CDS (centres de santé) : pivot FINESS pour la
résolution commune, échec prod 7,20 % `unmatched_locality` sur adresses
CEDEX.**

### Root cause

La 1ʳᵉ ingestion CDS réelle (GitHub Actions run 25927997008) a échoué au
seuil `unmatched_locality` (7,20 % > 5 %). Cause : le CSV CNAM porte des
adresses CEDEX (`DIJON CEDEX`, code postal CEDEX `21078`…) non matchables
contre l'index `(code_postal, ville)` de geo.api.gouv. Le message d'erreur
suggérait à tort un « INSEE commune drift ».

### Fix

- **Pivot FINESS autoritaire** : la commune (`code_insee`/dept/`geom`) est
  désormais résolue via la table `finess` déjà ingérée (`num_finess →
  code_insee`), le géocodage DREES étant fiable et immunisé contre les
  adresses CEDEX. Fallback `(cp, ville)` conservé pour les CDS pas encore
  dans FINESS (latence sync bimestrielle DREES).
- **Fold arrondissement → commune** (`parentCommuneInsee`) : FINESS porte
  l'INSEE arrondissement (Paris 75101-75120, Lyon 69381-69389, Marseille
  13201-13216) que geo.api.gouv `/communes` n'expose pas — sans ce repli le
  pivot ratait 100 % des CDS de ces 3 villes (cohort le plus dense).
- **Index `byInsee`** ajouté à `CommuneIndex` (résolution O(1) par code INSEE).
- **Garde-fous anti-silent-failure** : seuil drop-ratio `code_insee` null
  dans `finess` (`FINESS_NULL_INSEE_THRESHOLD` 2 %, dénominateur = lignes
  fetchées), plancher index relevé 50K → 70K, compteur orphan-INSEE
  (FINESS présent mais code_insee absent de l'index commune) séparé de la
  latence DREES et thresholdé (`ORPHAN_INSEE_THRESHOLD` 1 %) avant l'atomic
  swap. Log de résolution discriminé `via_finess / fallback_drees_lag /
  fallback_orphan_insee`.
- Message d'erreur `unmatched_locality` corrigé (pointe la fraîcheur FINESS
  puis le format source, plus le faux « INSEE drift »).

## [0.10.2] — 2026-05-15

**Patch — fix P0 `professionnels_rpps_in_radius` (timeout 57014 dans les
communes denses) + 2 corrections de cohérence + garde-fou généralisé.**

### Fix P0 — `rpps_in_radius` timeout systématique en commune dense

Symptôme : `professionnels_rpps_in_radius` renvoyait systématiquement
`57014: canceling statement due to statement timeout` dès que le point de
recherche tombait près du centroïde d'une commune dense.

Root cause **prouvée** (EXPLAIN ANALYZE prod, transaction ROLLBACK) : les
coordonnées RPPS sont des centroïdes commune. Les communes denses empilent
des dizaines de milliers de lignes au **point géographique identique**
(Paris/75056 = 76 798 lignes, Marseille = 29 993, Toulouse = 21 695,
Lyon = 17 276). L'index GiST `rpps_geog_gist` ne peut rien élaguer (tous les
points identiques passent le `&&` bbox) → recalcul `ST_DWithin`/`ST_Distance`
géographique **par ligne sur les ~77 k lignes co-localisées** = **15 913 ms**
mesurés → dépasse le `statement_timeout=3s` du rôle `anon`. Ni régression de
code, ni index perdu (`rpps_geog_gist` présent 163 MB), ni stats périmées
(analyze 2026-05-13), ni generic plan (custom plan littéral AUSSI à 15,9 s).
Bug latent de scaling O(lignes/commune) : un point rural résout en 198 ms.

Fix (`20260515T030000_rpps_in_radius_commune_centroids.sql`) : nouvelle
matview `rpps_commune_centroids` (1 centroïde représentatif par commune,
~milliers de lignes, GiST dédié) ; `rpps_in_radius` réécrite pour résoudre
d'abord les communes dans le rayon (KNN instantané sur la petite matview)
puis récupérer ≤ `p_limit` lignes **par commune** en early-stop déterministe
(`CROSS JOIN LATERAL` + `ORDER BY r.id` adossé au nouvel index
`rpps_insee_id_idx (code_insee, id)`) — aucun calcul géo par-ligne sur le
cluster. Sentinelle `P0002` si la matview est vide (doctrine anti-"0
silencieux" héritée de `count_rpps`). Mesuré end-to-end en prod :
**15 913 ms → 63 ms (~250×)**. Signature,
colonnes `RETURNS TABLE`, GRANT, contrat MCP **strictement inchangés**.
Trade-off documenté : filtrage rayon à la granularité commune (cohérent avec
la précision centroïde ~3 km déjà documentée du tool ; vérifié : 0 ligne
`geog NOT NULL` sans `code_insee` → résolution complète, aucune perte).
Matview wirée dans le refresh post-swap (`scripts/ingest/rpps.ts`) +
whitelist `ingest_refresh_matview`.

### Garde-fou staging-parity généralisé à RPPS (bug latent corrigé)

`scripts/ingest/staging-parity.test.ts` étendu à la table `rpps` (était
limité à `annuaire_ameli`) + découverte matview élargie (`_stats`|
`_centroids`) + ancre `rpps_commune_centroids`. Ce garde-fou a **révélé un
bug latent pré-existant** : 3 index prod `rpps` créés après la dernière
`ingest_create_rpps_staging` (20260510T020000) n'y étaient pas répliqués —
`rpps_nom_trgm_idx`, `rpps_prenom_trgm_idx` (→ `rpps_search_by_name` cassé
au swap mensuel), `rpps_profession_savoir_faire_partial_idx`. Corrigé :
`ingest_create_rpps_staging` recréée en superset strict (section 4 de la
migration).

### Cohérence `categorieCodes` densité (panorama vs standalone)

`densiteProfessionnelsSante` retombait sur `?? []` → la RPC appliquait son
propre défaut `['C','M']` quand aucune catégorie n'était passée (chemin
`panorama_sante_territoire`), alors que le tool standalone
`densite_professionnels_sante` passe `['C']` explicite — MÊME commune,
densités différentes selon le chemin. Résolu sur la source unique
`CATEGORIE_CODES_DEFAUT` (`['C']`, Civil seul) dans `buildRppsFilters`,
appliqué à TOUS les callers ; le param échoué `parametres.categorieCodes`
reflète désormais exactement ce qui est compté.

### `centres_sante_*` : `include_freshness` désormais honoré

`cds` ajouté à `INGEST_SOURCES` (+ cadence hebdo). `centres_sante_in_radius`
honorait un `include_freshness` exposé au schéma mais ignoré silencieusement
(no-op) ; `centres_sante_by_finess` n'avait pas le param (asymétrie vs
`etablissement_by_finess`). Les deux wirent maintenant `withFreshness(['cds'])`
(symétrie `not_found` sans freshness). `data_freshness` liste désormais CDS.

Migrations : `20260515T030000_rpps_in_radius_commune_centroids.sql` (4
sections : matview + RPC + whitelist + staging-create superset). Lib (`src/`)
modifiée → package npm bumpé. 873 tests verts.

## [0.10.1] — 2026-05-15

**Patch — fix timeout Postgres 57014 sur 3 RPC Ameli (root cause prouvée en prod).**

Symptôme : `ameli_lister_specialites`, `ameli_lister_types_ps`,
`ameli_by_specialite_dept` renvoyaient par intermittence
`57014: canceling statement due to statement timeout` (systématique à cache
froid post-ingest hebdo / éviction par les requêtes RPPS 2.23M). Diagnostic
EXPLAIN ANALYZE en prod (transaction ROLLBACK, zéro mutation) :

- **`ameli_by_specialite_dept`** : `WHERE a.code_departement = p_departement`
  avec `p_departement` typé `TEXT` → Postgres caste la **colonne indexée
  `code_departement CHAR(3)` en text** (`(code_departement)::text = $1`),
  rendant `annuaire_ameli_dept_sort_covering_idx` inutilisable → fallback
  `insee_idx`, scan/filtre ~460K lignes (254 ms / **265 786 buffers**).
  Ce n'était PAS un problème generic-vs-custom plan (les deux étaient lents).
  **Fix A** : RPC réécrite `LANGUAGE plpgsql` + `EXECUTE format(... %L::CHAR(3)
  ...)` (même pattern que `rpps_par_specialite_dept` V0.5.4, jamais porté à
  Ameli jusqu'ici). Mesuré : **254 ms / 265 786 buffers → 5,5 ms / 90
  buffers**, parité de sortie byte-identique vérifiée sur 6 cas.

- **`ameli_lister_specialites` / `ameli_lister_types_ps`** : `Seq Scan` de
  462K lignes / 154 MB + HashAggregate à chaque appel (GROUP BY non
  indexable). La sous-requête corrélée O(N²) était négligeable (red herring).
  **Fix B/C** : materialized view `ameli_nomenclature_stats` pré-agrégée (~65
  lignes), refresh post-swap via `ingest_refresh_matview` (whitelist étendue),
  pattern `rpps_savoir_faire_stats` V0.8.2. Mesuré : **~330 ms → ~43 ms**,
  parité byte-identique. Garde `status: "partial"` ajouté côté
  `scripts/ingest/ameli.ts` (symétrie RPPS) pour ne pas masquer un échec de
  refresh en `success`.

- **Garde-fou** : nouveau test structurel `scripts/ingest/staging-parity.test.ts`
  (sans DB) — échoue si un index prod `annuaire_ameli` n'est pas répliqué
  dans `ingest_create_annuaire_ameli_staging()` (perte silencieuse au swap
  hebdo, déjà arrivé 2× historiquement) ou si une matview refresh par un
  script ingest est hors whitelist `ingest_refresh_matview`.

Migrations : `20260515T020000_ameli_by_specialite_dept_execute_format.sql`,
`20260515T020100_matview_ameli_nomenclature.sql`. Aucun changement d'API MCP
(sémantique de sortie strictement identique). 872 tests verts. Hotfix
DB-side : package npm/MCP Registry inchangé vs 0.10.0 (la lib `src/` et
l'endpoint `api/` ne changent pas — fix dans les migrations SQL + script
d'ingestion, non packagés).

## [0.10.0] — 2026-05-15

**Minor — `inspect_site` agrégateur 360 + nouvelle source CDS (centres de santé).**

Sprint V0.10.0 : 1 nouveau tool composé pour la vue 360 d'un établissement
santé (pendant naturel de `panorama_sante_territoire` côté site), + nouvelle
source d'ingestion CDS (centres de santé Annuaire Ameli CNAM) avec 2 tools
MCP dédiés exposant la donnée métier carte_vitale / APCV / spécialités
exercées sur place que FINESS catégorie 124 n'a pas. **34 tools exposés**
(31 V0.9.4 + 3). 865 tests verts (+36 vs V0.9.4).

### Ajouté

- **`inspect_site(num_finess)`** — vue 360 d'un établissement santé en 1
  call MCP. Composition pure de `verifier_site_actif` + `rpps_dans_etablissement`
  + `historique_etablissement` en parallèle (`Promise.all`). Retourne 4
  sections : identification FINESS (raison sociale, adresse, téléphone),
  statut administratif SIRENE (verdicts site + groupe via SIRET resolver,
  best_match, dinum_errors, explication LLM-friendly), professionnels
  rattachés (count exact + sample), historique INSEE (timeline périodes).
  Section `historique` encapsulée en `available: false` quand FINESS existe
  mais aucun SIRET candidat (RPPS vide + DINUM 0 match) — au lieu d'un
  silent dropping. `LookupResult` discriminé pour cohérence avec les
  sous-tools. Surcoût admis : pivot RPPS→DINUM exécuté en double (verifier
  + historique partagent la cascade), p95 ≤ 600 ms — acceptable pour un
  agrégateur. Optimisation différée à V0.11+ via factor `_loadSiteContext`
  dans `cross-source.ts`. Alias DX : `numFiness`/`finess`/`id` → `num_finess`.
- **Source CDS — Centres de Santé** (Annuaire santé Ameli CNAM, ~3K
  structures, sync hebdomadaire). Pipeline complet calqué sur Ameli PS :
  - **Migrations SQL** :
    - `20260515T010000_table_centres_sante` — table `centres_sante`
      (PK `etab_finess` CHAR(9), donnée métier `accepte_carte_vitale` /
      `accepte_apcv` BOOLEAN, `specialites_codes`/`libelles` TEXT[]
      dénormalisé, `type_etab_code` 124/125, geog GENERATED STORED, RLS anon
      SELECT). Indexes GIST sur geog, B-tree sur dept/insee/type, GIN sur
      `specialites_codes` pour `?|` any-of performant.
    - `20260515T010100_rpc_centres_sante_staging` — RPC SECURITY DEFINER
      superset strict (lesson V0.5.1).
    - `20260515T010200_canary_cds_extension` — étend `check_ingest_canary`
      à la source `cds`, seed 2 cibles canary TODO à valider après 1ère
      ingestion réelle.
    - `20260515T010300_rpc_centres_sante_query` — RPCs `centres_sante_in_radius`
      (PostGIS ST_DWithin + filtre GIN any-of spécialités + carte_vitale +
      type_etab) et `centres_sante_by_finess` (lookup PK).
  - **Script `scripts/ingest/cds.ts`** (276 lignes) — pattern download
    SHA256 short-circuit + pre-validate + fetchAllCommunes + groupBy
    `etab_finess` (volume bound ~600 KB RAM) + dédup spécialités via Map +
    insert batched + atomic_swap + canary. Thresholds calibrés (MIN_CDS=2K,
    MAX_CDS=5K, structural ≤ 1%, unmatched_locality ≤ 5%). Gestion des
    leading zeros etab_finess + parseStrictBoolean + warn sur drift schéma
    CNAM (carte_vitale = "1" / "yes" → false par défaut, observable ops).
  - **Workflow `.github/workflows/ingest-cds.yml`** — cron lundi 06:00 UTC
    (2h après le slot Ameli pour ne pas saturer data.gouv), timeout 15 min,
    auto-issue on failure avec causes typiques pré-listées.
  - **Lib `src/sante/cds-db.ts`** (200 lignes) — `getCdsInRadius` +
    `getCdsByFiness` (LookupResult discriminé), shape métier propre
    (`specialites: { codes, libelles }`, `type_etab: { code, libelle }`,
    coords centroïde commune null si geom malformé — pas de Golfe-de-Guinée
    silencieux).
  - **Tools MCP** : `centres_sante_in_radius` (filtres `specialite_codes`
    array any-of, `accepte_carte_vitale` boolean optionnel, `type_etab_codes`
    array, alias DX radius/latitude) + `centres_sante_by_finess` (alias DX
    numFiness/finess/etab_finess). Documentation stricte L.1461-2 CSP
    "Source : Annuaire santé Ameli, Assurance Maladie".
- **Type `IngestSource`** étendu à `"cds"` (4 sources désormais : finess,
  ameli_ps, rpps, cds).
- **GeoPrecision `centroide_commune_cds`** — note dédiée mentionnant la
  source CNAM + L.1461-2 CSP + pivot via `etab_finess` pour précision
  adresse. Helper `cdsRadiusMetadata`.
- **Helper générique `buildListQueryResult<TRaw,TOut,TMeta>`** (`db-helpers.ts`)
  — factorise le pattern `expectRpcRows → truncation → slice → map`. Adopté
  par `cds-db.ts` ; migration des 5 occurrences pré-existantes au backlog.
- **Garde anti-drift booléen CDS** — `parseStrictBoolean` signale les
  fallbacks (valeur ni "true" ni "false") ; l'ingestion REFUSE le swap si
  le taux dépasse `BOOLEAN_FALLBACK_THRESHOLD` (1 %). Empêche de publier
  une table où `accepte_carte_vitale` est massivement faux si CNAM bascule
  le schéma `true/false` → `1/0` (donnée santé métier différenciante).
- **Const `CDS_TYPE_ETAB`** {STANDARD: "124", DENTAIRE: "125"} — source de
  vérité unique pour les codes type établissement Annexe B.
- **Script package.json `ingest:cds`** — `tsx scripts/ingest/cds.ts`.

### Notes opérationnelles

- **Migrations à appliquer en prod manuellement** via Dashboard SQL Editor
  (les 4 fichiers `20260515T010*`) ou via `mcp__claude_ai_Supabase__apply_migration`.
  L'ordre est important : `010000` (table) → `010100` (staging RPC) →
  `010200` (canary) → `010300` (query RPCs).
- **Canary CDS inactif par design** — la migration `010200` ne seed AUCUNE
  cible `cds` (les vrais `etab_finess` notoires sont inconnus avant la 1ère
  ingestion). Le RPC retourne `[]` pour `cds` (inactif sans bruit, comme
  `ameli_ps`) — pas de cry-wolf. Activation via migration corrective
  `_canary_cds_real_seeds` une fois 3-5 CDS stables identifiés en base.
- **`withFreshness` non câblé pour `cds`** — `centres_sante_in_radius` ne
  passe pas par le wrapper freshness pour l'instant (le type `IngestSource`
  côté freshness reste sur 3 sources). Workaround : appeler `data_freshness`
  séparément avec `source: "cds"`. Câblage propre prévu en V0.10.1.
- **Bump version** : 3 sources (`package.json`, `server.json`,
  `src/core/version.ts`) à passer de `0.9.4` à `0.10.0` AVANT release npm
  (séquence `scripts/release.sh`).

## [0.9.4] — 2026-05-14

**Patch — fix timeout 57014 Ameli + polish dette technique.**

Mini-sprint quick wins V0.9.x focalisé sur Sentry FRANCE-DATA-MCP-3 (timeout
SQL 57014 sur `professionnels_par_specialite_dept`, 3 events 13-14 mai sur
users OpenAI et Claude). Fix structurel par index couvrant aligné sur
l'ORDER BY de la RPC, instrumentation diagnostic Sentry, et 5 refactors
post-V0.9.3 backlog `P2 — Polish` exécutés en parallèle. 829 tests verts
(vs 801 V0.9.3, +28 tests).

### Ajouté

- **Index couvrant Ameli** (migration `20260514T090000_idx_ameli_dept_sort_covering`) —
  `annuaire_ameli (code_departement, code_insee NULLS LAST, nom, prenom, id)`
  aligné sur l'ORDER BY exact de `ameli_by_specialite_dept`. Postgres peut
  désormais faire un Index Range Scan + ordering gratuit et s'arrêter au
  LIMIT au lieu d'un top-N heapsort en RAM sur les départements denses.
  Coût query : O(N log N) → O(LIMIT). Bénéficie en particulier au cas
  "department-only sans filtre" non couvert par les composite indexes V0.4.1.
  Mirror staging via `ingest_create_annuaire_ameli_staging` superset strict
  → survit au swap hebdo.
- **`api/_lib/error-context.ts`** — propagation de context diagnostic
  anonymisé via symbol non-enumerable, lu par `captureMcpError` pour
  enrichir le scope Sentry. Garde la lib `src/` libre de toute dépendance
  Sentry (règle OSS). Double anti-leak : `Symbol.for("mcp.query_context")`
  (invisible à `JSON.stringify` / `Object.keys` / `getOwnPropertyNames`) +
  non-enumerable defense-in-depth. Rejet explicite des arrays
  (Sentry `setContext` attend un object plain).
- **`api/_lib/once-warner.ts`** — helper `onceWarner()` + spécialisation
  `prodOnlyConfigWarner(code, message, captureFn)` qui factorise les 4
  flags one-shot warn module-level (`axiomWarningEmitted`, `bufferOverflowWarned`,
  `breakerOpenWarned`, `saltWarningEmitted`). Rend la mécanique mécanique
  au lieu de discipline humaine ("aligné avec X").
- **Instrumentation Sentry tool `professionnels_par_specialite_dept`** —
  context anonymisé (`departement`, `has_specialite_filter`, `has_type_ps_filter`,
  `offset`, `limit`) attaché au throw, surfacé dans le scope `mcp_query`.
  Type `AmeliQueryErrorContext` strict bloque l'ajout de PII au compile time.
  Si retimeout malgré l'index, on aura le pattern exact en un click Sentry.
- **Constantes `DROP_STALE_PREVIOUS_DEFAULT_DAYS = 7`** et
  **`DROP_STALE_PREVIOUS_MAX_DAYS = 365`** exportées depuis
  `scripts/ingest/shared.ts` — miroir des bornes RPC SQL. Consommées par la
  CLI `drop-stale-previous.ts` (auparavant magic numbers en dur).
- **Log `axiom_circuit_breaker_closed: cool-down expired, retrying flush`**
  émis quand le breaker se réarme. Observabilité ops côté Vercel Logs sans
  re-pinger Sentry (event d'origine `axiom_circuit_breaker_open` reste seul
  côté alerting).
- **28 tests ajoutés** : 10 `error-context` (attach/extract/Array reject/
  getOwnPropertyNames defense), 16 `once-warner` (8 `onceWarner` idempotence /
  reset / payload variable / exception non catchée + 8 `prodOnlyConfigWarner`
  prod/preview/dev gate / idempotence / reset / verbatim code+message),
  2 `sentry.test` (scope `mcp_query` push + absent quand no context),
  1 assertion ajoutée à `observability.test` (log `circuit_breaker_closed` au
  reset cool-down). Total 829 tests verts.

### Modifié

- **`captureMcpError`** (`api/_lib/sentry.ts`) — lit le context attaché
  via `extractErrorContext(err)` et push dans `scope.setContext("mcp_query", ...)`
  uniquement si non-undefined (pas de scope vide).
- **`warnMissingSaltOnce` / `warnMissingAxiomOnce`** — refactorés vers
  `prodOnlyConfigWarner`. Comportement runtime identique (env check
  prod+preview, fingerprint Sentry stable), code 50 % plus court.
- **Tool handler `professionnels_par_specialite_dept`** — wrap try/catch
  qui attache un context anonymisé à l'erreur AVANT re-throw. `console.error`
  en 1re ligne du catch (robuste au hook `enforce-logging` qui scanne 8
  lignes après le `catch (err) {`).

### Backlog post-V0.9.4

- Union typée `McpConfigWarningCode` pour fermer les codes Sentry config_warning
  (reporté tant que <4 codes en usage)
- Si retimeout 57014 malgré l'index couvrant : Option B — réécrire la RPC
  `ameli_by_specialite_dept` en `EXECUTE format(...)` pour custom plan
  systématique (lesson V0.5.2-V0.5.4 documentée dans CLAUDE.md)
- Tools composés `panorama_sante_territoire` / `inspect_site(num_finess)`
- CDS centres de santé (CSV 3 Mo, pipeline Ameli-like)
- DOM widening FINESS (`code_insee` CHAR(5))

## [0.9.3] — 2026-05-14

**Patch — polish refactor legacy + observabilité avancée.**

Second mini-sprint quick wins V0.9.x sur le backlog `P2 — Polish` et
`P2 — Observabilité` : circuit breaker Axiom pour stopper les fetch quand
le token est révoqué/dataset absent, helpers boundary `requireRppsId` /
`requireSiretId` (miroirs V0.9.2 `requireFinessId`), DROP différé des
`<source>_previous` quand l'ingestion stagne, et 4 micro-refactors qui
suppriment des duplications repérées en review V0.9.2.

### Ajouté

- **Circuit breaker Axiom** (`api/_lib/observability.ts`) — après
  `AXIOM_BREAKER_THRESHOLD = 5` erreurs 4xx consécutives (auth/scope/dataset),
  coupe les fetch pendant `AXIOM_BREAKER_COOL_DOWN_MS = 5 min` et émet UN
  `Sentry.captureMessage("axiom_circuit_breaker_open", warning)` avec
  fingerprint stable. Les 5xx (panne transient Axiom) et erreurs réseau
  n'incrémentent PAS le compteur — retry au prochain flush. Succès → reset.
  Évite de spammer Axiom + Sentry quand la misconfig persiste.
- **`requireRppsId(args, key="rpps_id")`** (`api/_lib/args.ts`) — validator
  tool boundary, miroir de `requireFinessId` (3 branches d'erreur : clé
  absente, type wrong, format wrong via `RPPS_ID_PATTERN`). Refactor caller
  `professionnel_by_rpps` qui dupliquait `asString + trim + custom error`.
- **`requireSiretId(args, key="siret")`** — validator tool boundary,
  partage `SIRET_PATTERN` (14 chiffres) avec la lib. Refactor caller
  `etablissement_by_siret` qui dupliquait la regex inline.
- **`RPPS_ID_PATTERN` + `SIRET_PATTERN`** (`src/sante/db-helpers.ts`) —
  source de vérité unique, miroirs de `NUM_FINESS_PATTERN` (V0.9.2). Le
  pattern RPPS est aussi consommé par `getRppsById` (lib).
- **`dropStalePrevious()`** + RPC `ingest_drop_stale_previous(p_prod_table,
  p_source, p_max_age_days=7)` (migration `20260514T080000`) — drop
  `<prod>_previous` si `MAX(ingest_log.started_at WHERE status='success') >
  max_age_days`. Retour discriminé (`dropped` / `kept` / `absent` /
  `no_history`) parsé par `parseDropStalePreviousOutcome`. Idempotent.
  Économie disk principale sur `rpps_previous` (~700 MB) et `ameli_ps_previous`
  (~150 MB) quand l'ingestion stagne.
- **`scripts/ingest/drop-stale-previous.ts`** — CLI standalone qui boucle
  sur les 3 sources (`finess`, `ameli_ps`, `rpps`) et appelle
  `dropStalePrevious` avec `--max-age-days=N` configurable. À lancer
  manuellement ou via GitHub Action de maintenance hebdo.
- **`resolveCategorieCodes(codes?)`** (`src/sante/rpps-db.ts`) — helper
  pure qui défausse explicitement le default TS-side `[C]` (Civil seul)
  quand l'array d'input est vide ou undefined. Consommé par
  `getRppsParSpecialiteDept` et `getRppsByName`. JSDoc documente le piège
  sémantique avec les 4 autres wrappers qui passent `?? []` (sémantique
  différente : laisse la RPC retomber sur son COALESCE SQL).
- **17 tests ajoutés** : 7 circuit breaker (threshold, 5xx ignoré, network
  error ignoré, reset success, cool-down, one-shot Sentry, drop buffer),
  4 INSEE/ANS 429 (sustained → null/api_error, transient → recover),
  5 `parseDropStalePreviousOutcome` (4 formats + drift contrat),
  1 re-tripp breaker après cool-down,
  2 sémantique `resolveCategorieCodes` (`[]` vs `[C]`). Total 801 tests
  verts (vs 781 V0.9.2).

### Modifié

- **`getFinessByCategorie`** (`src/sante/finess-db.ts`) — migré de
  `getAnonClient` (typé) vers `getUntypedAnonClient` pour supprimer le cast
  overkill `null as unknown as string`. Pattern aligné sur `countFiness`
  et tous les wrappers `rpps-db.ts`.
- **`getRppsById`** — utilise désormais `RPPS_ID_PATTERN` (source de vérité
  partagée) au lieu de la regex inline `/^\d{11,12}$/`.
- **`__resetAxiomStateForTesting`** — reset aussi le state du circuit
  breaker (compteur 4xx, instant de réouverture, flag warned). Helper
  `__getAxiomBreakerStateForTesting()` exposé pour les assertions.

### Backlog post-V0.9.3

- Tools composés `panorama_sante_territoire` / `inspect_site(num_finess)`
- CDS centres de santé (CSV 3 Mo, pipeline Ameli-like)
- DOM widening FINESS (`code_insee` CHAR(5))
- INSEE Melodi (séries macro libre sans clé pour dénominateurs population)

## [0.9.2] — 2026-05-14

**Patch — observabilité production + nettoyage dette legacy.**

Mini-sprint quick wins post-V0.9.1 : un endpoint `/healthz` pour les monitors
externes, escalade Sentry sur les warns one-shot RGPD/observabilité, capture
groupée des timeouts Postgres 57014, et factorisation de deux duplications
(API key reader + FINESS ID validator) repérées dans le backlog `P2 — Polish`.

### Ajouté

- **`/healthz` endpoint** (`api/healthz.ts`) — GET/HEAD retournent 200 + JSON
  `{ status, version, timestamp, config }` où `config` expose des booléens
  par dépendance (Axiom, IP salt, Sentry, Supabase, INSEE SIRENE, ANS FHIR,
  Upstash). Aucune valeur d'env var leakée. Path rewrite `/healthz` →
  `/api/healthz`, CORS `*`, `Cache-Control: no-store`, `maxDuration: 5s`.
  Consommable par Uptime Kuma, Better Stack, Smithery, etc.
- **`captureMcpConfigWarning(code, message)`** (`api/_lib/sentry.ts`) — capture
  d'un `Sentry.captureMessage` avec `level: warning`, tag `mcp.config_warning`
  et fingerprint stable basé sur le `code` pour grouper toutes les instances
  d'un même warn one-shot dans UNE issue Sentry. Appelé depuis
  `warnMissingSaltOnce` (code `missing_ip_salt`) et `warnMissingAxiomOnce`
  (code `missing_axiom_config`). Sans ce signal, un oubli d'env var en prod
  dégrade silencieusement une promesse PRIVACY.md.
- **Détection Postgres timeout 57014 dans `captureMcpError`** — quand le
  message d'erreur matche `(57014)` (code SQLSTATE injecté par
  `formatRpcError`), ajout d'un tag `mcp.postgres_code=57014`, escalade en
  `level: warning` et fingerprint stable `[mcp_postgres_timeout, method, tool]`.
  Toutes les timeouts d'un même tool sont groupées dans une seule issue Sentry —
  un volume anormal sur ce groupe = signal d'index manquant à investiguer,
  pas une panne à pager. Lib OSS reste sans dépendance Sentry (détection regex
  côté `api/` uniquement).
- **`readApiKeyEnv(name)`** (`src/core/env.ts`) — helper centralisé pour les
  secrets API : lit `process.env[name]`, trim + strip quotes entourantes,
  retourne `null` si absente/vide après nettoyage. Élimine la duplication
  entre `getInseeApiKey` et `getAnsFhirApiKey` (Vercel UI conserve parfois
  les `"<UUID>"` → 401 silencieux indiscernable d'une clé révoquée).
- **`requireFinessId(args, key?)`** (`api/_lib/args.ts`) — valide qu'un argument
  tool MCP est un FINESS (9 chiffres exactement après trim). Throw `RangeError`
  avec message explicite incluant le paramètre attendu + un exemple. Remplace
  6 callers répétés dans `api/tools.ts` qui faisaient `asString + check vide`
  sans valider la longueur ni le format chiffres. Defense-in-depth au tool
  layer (message LLM-friendly) + RPC Postgres (CHAR(9) reject).
- **Tests** — 30 nouveaux tests : 6 healthz (GET/HEAD/405, booléens, secrets
  non leakés, axiom host EU/US), 4 captureMcpConfigWarning (sans/avec DSN,
  Sentry throw, init failed), 2 warns one-shot relayés (rate-limit + axiom),
  4 timeout 57014 (tags + fingerprint avec tool / sans tool / non-timeout /
  err null), 7 requireFinessId (trim, custom key, type non-string, < 9 chars,
  > 9 chars, non-numérique, message d'erreur), 7 readApiKeyEnv (absente, vide,
  whitespace, trim, quotes ", quotes ', quotes internes préservées).

### Modifié

- **`getInseeApiKey` / `getAnsFhirApiKey`** délèguent à `readApiKeyEnv`. Aucun
  changement de comportement, juste élimination d'une duplication.
- **JSDoc `SavoirFaireEntry.libelle`** (`rpps-db.ts`) — corrigée pour refléter
  le comportement réel de la matview `rpps_savoir_faire_stats` :
  `MAX(savoir_faire_libelle)` retient le **dernier alphabétiquement**, PAS
  le plus fréquent. Stable et déterministe, suffisant pour disambiguation
  côté LLM (le `code` reste l'identifiant). Backlog `P2 — Polish` reporté
  V0.9.1.
- **`toFinessResult`** (`finess-db.ts:249`) — aligné sur `rpps-db.ts:toResult`
  pour éviter un `(0,0)` Golfe-de-Guinée silencieux quand `geom.coordinates`
  est malformé : check `typeof === "number"` + fallback `coords: null`.
  Backlog `P2 — Refactor legacy`.
- **`vercel.json`** — ajout de la fonction `api/healthz.ts` (maxDuration 5s),
  rewrite `/healthz` → `/api/healthz`, headers CORS dédiés.

### Fix

- **Version mismatch** — `src/core/version.ts`, `package.json` et `server.json`
  passés à `0.9.2` en synchrone (lesson V0.9.1).

## [0.9.1] — 2026-05-14

**Patch — log drain Axiom + privacy hardening + fix format CI.**

V0.9.1 publie officiellement le code Axiom log drain (push miroir des logs
MCP vers un dataset Axiom avec rétention 30 jours, fail-soft) et le privacy
hardening du hash IP (salt via `FRANCE_DATA_IP_SALT`, warn one-shot anti
silent-failure RGPD) qui avaient été embarqués accidentellement dans le
commit Biome `f54b87f` mais sans le format Biome final. Cette release fix
le format CI, synchronise `src/core/version.ts` (qui était resté à 0.8.3),
et expose ces fonctionnalités au consommateur du wrapper npm.

### Ajouté

- **`flushMcpEventsToAxiom`** — log drain Axiom (push batch en `finally` du
  handler MCP, parallèle à `flushSentry` via `Promise.allSettled`). Config via
  `AXIOM_TOKEN` + `AXIOM_DATASET` + `AXIOM_HOST` optionnel (`api.axiom.co`
  par défaut, `api.eu.axiom.co` pour la région EU). Buffer module-level cap 500
  avec warn one-shot si overflow. Timeout 1.5 s via `AbortSignal`. Fail-soft sur
  tout chemin (token absent, fetch reject, HTTP 4xx/5xx, body unreadable).
- **`warnMissingAxiomOnce`** — `console.error` one-shot en production si Axiom
  non configuré, signalant que la promesse PRIVACY.md de rétention 30 j n'est
  pas tenue. Symétrique à `warnMissingSaltOnce` côté `rate-limit.ts`.
- **Type `AxiomEvent`** — exige `_time: string` au compile time pour cohérence
  avec l'indexation Axiom.
- **16 nouveaux tests** sur le push Axiom (no-op, batch headers, URL encoding,
  `AXIOM_HOST` override + whitespace fallback, 4xx/5xx, fetch reject, body
  unreadable, buffer cap + overflow warn, warn one-shot prod, idempotence).

### Modifié

- **`logMcpEvent`** — refactor : extraction de `buildCanonicalRecord` partagé
  entre l'émission console et l'enqueue Axiom. Comportement public inchangé.
- **`api/mcp.ts` finally** — `await Promise.allSettled([flushSentry(),
  flushMcpEventsToAxiom()])` pour borner la latence ajoutée à
  `max(flushSentry, flushAxiom)` (acceptable ~1.5 s p99 sur endpoint MCP
  non-temps-réel).
- **`hashIp` (rate-limit.ts)** — salt SHA-256 via `FRANCE_DATA_IP_SALT`,
  `.trim()` appliqué (whitespace ≡ absent), warn one-shot en production si
  salt manquant. Documenté dans `PRIVACY.md`.
- **`PRIVACY.md`** — politique RGPD complète : données collectées, données NON
  collectées, sous-traitants avec localisation, base légale (art. 6.1.f RGPD),
  rétention 30 j sur Axiom (région selon compte), droits d'accès / effacement /
  portabilité, contact data controller.
- **`.env.example`** — sections `FRANCE_DATA_IP_SALT` et `AXIOM_*` documentées
  avec procédure least-privilege.
- **`README.md`** — section *Garde-fous publics* mise à jour (hash IP salé,
  bullet RGPD pointant vers `PRIVACY.md`).

### Corrigé

- **`src/core/version.ts`** — était resté à `0.8.3`, désormais synchronisé à
  `0.9.1` (la version `0.9.0` initialement publiée annonçait `0.8.3` au client
  MCP via `initialize.serverInfo.version`).
- **CI Biome** — format des fichiers Axiom (`observability.ts`, tests).
- **`.gitignore`** — ajout `*.tgz` pour éviter de tracker les artefacts
  `npm pack` locaux.

### Backloggé (acceptable jusqu'à ~10 RPS)

- Circuit breaker après N erreurs 4xx Axiom consécutives.
- Healthz endpoint exposant l'état de configuration (Axiom, salt, Sentry).
- `Sentry.captureMessage` sur les warns one-shot (Sentry capte déjà les 500).

## [0.9.0] — 2026-05-14

**Densité communale + agrégateur panorama + UX MCP — feature majeure.**

V0.9.0 ajoute le niveau commune au tool `densite_professionnels_sante` via
le nouveau RPC `count_rpps_by_commune`, introduit le tool agrégateur
`panorama_sante_territoire` (densités multi-PS + count FINESS en 1 call),
et applique 3 améliorations UX significatives (alias paramètres, descriptions
inputSchema enrichies, messages d'erreur suggestifs) suite au constat partagé
en testant le MCP via ChatGPT / Claude : 2-3 essais ratés en moyenne avant
de trouver le bon nom de paramètre.

### Ajouté

- **`panorama_sante_territoire(code_insee, finess_familles?)`** — nouvel
  agrégateur santé en 1 call. Retourne en parallèle population (Melodi),
  densités médecins/infirmiers/pharmaciens vs national, et count FINESS par
  famille (`labo`, `pharmacie`, `ehpad`, `mco`, `msp_cpts` par défaut).
  Granularité mixte explicite : `niveau: "commune"` pour population + PS,
  `niveauEtablissements: "departement" | "indisponible"` pour FINESS (le
  RPC `count_finess_by_commune` est différé en V0.9.1). Réduit la friction
  LLM de 7-10 calls séquentiels à 1.
- **`densite_professionnels_sante` au niveau commune** — paramètre
  `code_insee` alternatif et exclusif à `code_dept`. Le champ retour
  `zone.niveau: "departement" | "commune"` rend la granularité observable.
- **`count_rpps_by_commune` RPC** (migration `20260514T070000`) — brique
  SQL. EXECUTE format + custom plan, index `rpps_insee_idx` existant.
  Garde-fou sentinelle `EXISTS (SELECT 1 FROM rpps LIMIT 1)` → SQLSTATE
  P0002 si table vide (anti faux positif « désert médical » sur ingest
  cassé).
- **`ingest_refresh_matview(p_matview TEXT)` RPC** (migration
  `20260514T060000`) — SECURITY DEFINER + whitelist hardcoded. Permet le
  REFRESH CONCURRENTLY post-swap atomique des matviews RPPS sans accorder
  de DDL public au service_role.
- **`refreshRppsMatviews` post-swap dans `scripts/ingest/rpps.ts`** —
  refresh des 2 matviews RPPS après chaque ingest mensuel. `log.status =
  "partial"` en cas de fail, préservé jusqu'à `writeIngestLog`.
- **`isValidCodeInsee` + `assertValidCodeInsee`** dans
  `src/territoire/dept-codes.ts` — validation stricte des codes INSEE
  5 chars. Rejette les préfixes territoriaux fantaisistes (96, 99, 20xxx).
- **Helpers UX `api/_lib/args.ts`** : `normalizeAliases` (warn sur
  collision), `requireString` (distingue absent vs mauvais type),
  `requireOneOf`, `suggestParamError`.
- **Constantes centralisées `rpps-types.ts`** : `RPPS_PROFESSION` (codes
  TRE_R94), `RPPS_SAVOIR_FAIRE` (anti-drift SM02/SM04 historique).
- **`src/sante/sources.ts`** — `SOURCE_LABELS` centralisé pour les
  attributions sources.

### Modifié

- **`densite_professionnels_sante` tool MCP** — XOR `code_dept` /
  `code_insee`. Alias `dept`, `departement`, `codeInsee`, `insee` acceptés.
  Description enrichie avec exemples, mention limite Paris/Marseille/Lyon
  arrondissements, fix « SM04 » Cardiologie (SM02 = Anesthésie-réanimation).
- **`densite_etablissements_sante`, `population_par_commune`,
  `population_par_departement`, `get_commune_by_code`,
  `autocomplete_commune` tools MCP** — alias paramètres applicables,
  descriptions enrichies avec exemples, messages d'erreur suggestifs.
- **`densiteProfessionnelsSante` + `densiteEtablissementsSante`** (lib TS)
  — population introuvable Melodi → `RangeError` (mapping JSON-RPC -32602)
  au lieu de `Error` générique.
- **`buildRppsFilters` extrait** — factorise la shape filtres entre
  builders dept et commune dans `densite.ts`.
- **`parseFamilles` désormais utilisé** par `panorama_sante_territoire`
  handler — throw au lieu de filter silencieux.

### Fixed

- Régression silencieuse `log.status = "success"` écrasant « partial »
  posé par `refreshRppsMatviews` (chopped en /review Passe 1).
- Sentinelle « rpps vide » initialement basée sur `pg_class.reltuples`
  → faux positif post-swap (chopped en /review Passe 2) → remplacée
  par `EXISTS`.
- Drift documentaire SM02 = « Cardiologie » corrigé partout.

### Documentation

- README FR + EN : 30 → 31 tools (ajout panorama_sante_territoire).
- `docs/installation-claude.md` : drift « 24 tools V0.7.0 » corrigé.
- `docs/backlog.md` : items P0/P1 V0.9 cochés.

### Tests

- 642 → 725 tests verts (+83 nouveaux V0.9). tsc strict clean, Biome
  clean. 3 passes /review (1 simplify + 2 review) — GO unanime Passe 3.

## [0.8.3] — 2026-05-14

**Fix performance `count_rpps` — matview `rpps_count_stats` pré-agrégée.**

Sentry FRANCE-DATA-MCP-4 reproduit en prod V0.8.2 :
`densite_professionnels_sante({code_dept:"75", profession_code:"10",
compare_national:true})` → `count_rpps(p_dept=NULL, profession_code='10',
mode_exercice IN ('L','S','M'), categorie IN ('C','M'))` → COUNT(*)
France entière sur ~500 K médecins, heap visit pour filtrer mode + categorie
→ ~22 s, statement_timeout anon (3 s) cancel 57014.

V0.8.0 (RPC count_rpps initial) avait anticipé ça via EXECUTE format pour
forcer un custom plan côté dept précis, mais la branche France entière
(p_dept IS NULL) reste un seq scan + filtres : pas viable.

### Modifié

- **Migration `20260514T050000_matview_rpps_count_stats.sql`** :
  - `CREATE MATERIALIZED VIEW rpps_count_stats` agrégée par
    (code_departement, profession_code, savoir_faire_code, mode_exercice_code,
    categorie_code) → COUNT(*). ~50-100 K rows attendus. Peuplée
    immédiatement au CREATE (WITH DATA default Postgres) — pas de REFRESH
    inconditionnel après pour éviter le double peuplement au 1er run et
    le risque d'AccessExclusiveLock prod au replay.
  - `CREATE UNIQUE INDEX … NULLS NOT DISTINCT` (PG15+) requis pour REFRESH
    CONCURRENTLY future. Cohérent avec GROUP BY (NULL=NULL). Préfixe
    `(profession_code)` couvre déjà le pattern de filtre le plus commun
    → pas d'index secondaire dédié (matview ~50-100 K rows, index scan
    <50 ms quel que soit le combo).
  - `GRANT SELECT TO anon`.
  - `CREATE OR REPLACE FUNCTION count_rpps` réécrite : `SUM(count_ps)`
    sur la matview, plus besoin d'EXECUTE format ni de branchement
    dept précis vs France entière. Sémantique strictement identique à
    V0.8.0 (defaults DREES, gestion NULL, validation regex dept).
  - **`SET statement_timeout = '2s'`** clause sur la fonction (scope
    invocation, pas `SET LOCAL` qui aurait fuité sur la transaction
    englobante du caller) : fail-fast si la matview drift en cardinalité
    ou si un seq scan inattendu se déclenche (cible <50 ms, marge x40).
    Au-delà → erreur Sentry observable au lieu de dégrader silencieusement
    vers le timeout anon par défaut (3 s).
  - **Garde-fou matview vide** : `SELECT COUNT(*) INTO v_matview_total
    FROM rpps_count_stats` en début de fonction, `RAISE EXCEPTION P0002`
    si la matview est vide (REFRESH WITH NO DATA, GRANT SELECT cassé,
    rollback partiel). Évite le pattern V0.8.1 (mode_exercice 1/2/3 vs
    L/S/M → 0 silencieux toute la France). Sentinelle <1 ms (PK index).

### Notes opérationnelles

- **Perf attendue** : <50 ms quel que soit le pattern de filtre
  (dept précis, France entière, combinaisons arbitraires) vs ~22 s en V0.8.2.
- **Matview figée jusqu'à REFRESH explicite** — même trade-off que
  `rpps_savoir_faire_stats` (V0.8.2). Au déploiement V0.8.3 : `CREATE`
  peuple immédiatement, aucune action manuelle requise.
- **TODO V0.8.4** : intégrer `REFRESH MATERIALIZED VIEW CONCURRENTLY
  rpps_count_stats` ET `rpps_savoir_faire_stats` dans
  `scripts/ingest/rpps.ts` post-swap atomique pour refresh mensuel
  automatique. Backporter aussi la suppression du REFRESH inconditionnel
  de `20260514T040000_matview_rpps_savoir_faire.sql` (gaspillage
  négligeable ~250 rows mais même risque rejeu).
- **Tests TS inchangés** : la signature TS de `countRpps` (rpps-db.ts:280)
  ne change pas. 642 tests existants doivent rester verts.
- **Dette docs notée hors scope** : `README.en.md` ligne 80 mentionne
  encore "v0.7.7" + "25 tools" alors qu'on est à V0.8.3 / 30 tools.
  À synchroniser au prochain passage docs.

## [0.7.5] — 2026-05-13

**Smithery quick win #2 : outputSchema sur 22 tools + structuredContent.**

Spec MCP 2025-06-18 §6.3 : `outputSchema` permet aux clients de type-check
les réponses et de mieux grounder un LLM consommateur. Score Smithery
attendu : +10.37pt (80 → 90+/100).

### Ajouté

- **6 patterns JSON Schema réutilisables** déclarés en tête `api/tools.ts` :
  - `LOOKUP_RESULT_OUTPUT_SCHEMA` : discriminé par `found`. `required: ["found", "lookupStatus"]`
    (validé contre `src/core/lookup-result.ts` qui garantit l'invariant).
  - `QUERY_RESULT_OUTPUT_SCHEMA` : `{count, results, truncated?, query_metadata?, freshness?}`.
    `truncated` optional (les tools de listing exhaustif `lister_*_ameli` ne le mettent pas).
  - `DINUM_QUERY_OUTPUT_SCHEMA` : shape native DINUM `{total, page, perPage, totalPages, entreprises, fallback?}`.
    Schema dédié car le handler `entreprises_in_radius` expose la pagination DINUM telle quelle (pas de normalisation `count/results`).
  - `COVERAGE_OUTPUT_SCHEMA` : audit de couverture FINESS vs SIRENE avec
    `coverage_ratio` nullable (zone rurale + NAF rare → `sirene_sirets === 0` → ratio non calculable).
  - `DATA_FRESHNESS_OUTPUT_SCHEMA` : tous les fields runtime-nullable typés `["string" | "number", "null"]`
    (1er déploiement → aucun succès enregistré, signal alarmant à propager au caller).
- **22 outputSchema assignments** sur les 25 tools : 9 LOOKUP, 11 QUERY (dont 2 lister_*),
  1 DINUM_QUERY, 1 COVERAGE, 1 DATA_FRESHNESS. Les 3 tools spec-violating
  (`autocomplete_commune` array-root, `geocode_adresse` / `reverse_geocode` nullable)
  n'ont volontairement pas d'outputSchema : spec MCP exige `type: "object"` littéral au root
  et un schema invalide ferait planter les clients stricts (Inspector v0.10+).
- **`structuredContent` dans `tools/call` response** (`api/mcp.ts`) : émis quand
  `tool.outputSchema` est défini ET result est un object non-array non-null. Permet
  aux clients MCP modernes (Inspector, Claude Desktop récent) de valider la réponse
  contre le schema déclaré.
- **Type `McpTool.outputSchema?: Record<string, unknown>`** : optional, non-breaking
  pour les tools sans schema.
- **`lookupStatus`** ajouté manuellement aux 3 branches de `professionnel_by_rpps`
  (le tool a des champs custom `source`/`fhir`/`ans_fhir_status` incompatibles avec
  les helpers `lookupFound`/`lookupNotFound` generic). Conforme au `LOOKUP_RESULT_OUTPUT_SCHEMA`
  qui requiert `lookupStatus`.

### Tests

- **606 tests verts** (603 → 606, +3 régressions outputSchema declarations).
- 3 nouveaux tests dans `api/tools.test.ts` : (1) 22 tools ont outputSchema,
  (2) 3 tools spec-violating n'ont volontairement pas d'outputSchema,
  (3) chaque outputSchema déclaré a `type: "object"`.

### Discipline post-fix

- `/review` pass 1 (3 agents code-simplifier + code-reviewer + silent-failure-hunter) →
  **NO-GO COMMIT** initial avec 8 findings :
  - 2 CRITICAL (ARRAY_RESULT viole spec, mapping QUERY_RESULT faux sur 4 tools)
  - 4 HIGH (DATA_FRESHNESS non-nullable, OBJECT_RESULT ne couvre pas null,
    DINUM/COVERAGE shape mismatch, structuredContent absent)
  - 2 MEDIUM (LOOKUP.lookupStatus required, JSDoc trompeurs)
- 8 fixes appliqués + 6 nouveaux schemas/refactors créés.
- `/review` pass 2 (2 agents) → **VERDICT GO COMMIT** après 5 fixes additionnels
  (professionnel_by_rpps lookupStatus, COVERAGE.coverage_ratio nullable,
  retrait OBJECT_OR_NULL_OUTPUT_SCHEMA dead code, retrait outputSchema sur 2 tools
  nullable, garde structuredContent stricte).

### Backlog V0.7.6+

- **Wrapper `professionnel_by_rpps` via `lookupFound`/`lookupNotFound`** (au lieu
  d'ajouter `lookupStatus` manuellement). Demande d'étendre `lookupNotFound` pour
  accepter des champs custom (`source`, `ans_fhir_status`). Cohérence avec les
  12 autres LOOKUP tools.
- **Tests E2E `structuredContent`** : ajouter dans `api/mcp.test.ts` (à créer)
  un test qui vérifie que `tools/call` émet `structuredContent` quand
  `outputSchema` déclaré, et ne l'émet pas pour `autocomplete_commune`.

## [0.7.4] — 2026-05-13

**Smithery quick wins : annotations MCP, descriptions params, doc Corse, icon.**

Améliorations distribution/discoverability post-V0.7.3 pour pousser le quality
score Smithery (72 → cible 88+/100, badge Verified).

### Ajouté

- **Annotations MCP sur les 25 tools** (spec 2025-06-18 §6.2) : `readOnlyHint: true`,
  `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true` sur 24
  tools. `data_freshness` reçoit la variante `idempotentHint: false` (sa réponse
  contient `staleness_days` qui varie dans le temps). 2 constantes
  `READ_ONLY_IDEMPOTENT_ANNOTATIONS` et `READ_ONLY_TIME_VARYING_ANNOTATIONS`
  (la 2e spread la 1re + override) factorisent les valeurs.
- **Type `McpToolAnnotations` strict** : 5 propriétés exactes de la spec
  (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`)
  au lieu de `Record<string, boolean>` qui aurait accepté un typo silencieusement.
  Convention CLAUDE.md "TypeScript strict, jamais `any`" appliquée.
- **Forward annotations dans `tools/list`** : `api/mcp.ts` map les annotations
  via spread conditionnel `...(t.annotations ? { annotations: t.annotations } : {})`
  (omet la clé si absente, conforme spec).
- **3 icon variations** dans `branding/icons/` (drapeau FR + caducée, hexagone +
  croix, lettermark FD) générées via nano-banana pro 2K. Pour upload Smithery
  + profile GitHub.

### Modifié

- **14 descriptions params ajoutées** sur `professionnels_rpps_in_radius` et
  `professionnels_rpps_par_dept` (center, radius_km, profession_codes,
  savoir_faire_codes, mode_exercice_codes, limit, offset).
- **Doc Corse harmonisée** sur les 4 tools qui prennent un `departement` :
  `professionnels_par_specialite_dept`, `professionnels_rpps_par_dept`,
  `rpps_search_by_name`, `etablissements_finess_by_categorie`. Wording uniforme
  `"Code département INSEE (ex: '75', '2A', '2B', '971'). Métropole 2 caractères
  (Corse '2A'/'2B', pas '20'), DOM/TOM 3 caractères."` — évite que les LLM
  clients passent `"20"` et obtiennent silencieusement 0 résultat sur la Corse.

### Discipline post-fix

- `/simplify` 3 agents + `/review` pass 1 3 agents → 4 findings appliqués
  (type strict, DRY constantes, doc Corse `rpps_search_by_name`, propagation
  doc Corse 3 autres tools).
- `/review` pass 2 2 agents → **VERDICT GO COMMIT**.
- 603 tests verts, tsc clean.

## [0.7.3] — 2026-05-13

**Hardening error handling : RangeError → -32602, Sentry bot-noise filter,
stubs MCP `resources/list` + `prompts/list`.**

Réagit à 2 events Sentry observés en prod post-V0.7.2 :

- **FRANCE-DATA-MCP-2** : `searchCommunes` (et ~24 autres validators caller-fault)
  throwaient `Error` standard, mappés en JSON-RPC `-32603 internal_error` avec
  capture Sentry parasite, alors que l'input invalide est une faute caller
  (`-32602 bad_request`).
- **FRANCE-DATA-MCP-1** : bot scanner JSON-RPC malformé tombe dans le catch
  root → Sentry-flood récurrent dès qu'un scanner balaye l'endpoint.

### Ajouté

- **`requireLonLatStrict(args)`** (`api/tools.ts`) : nouveau helper qui factorise
  l'extraction `lon`/`lat` via `coerceNumber` (rejet strict des inputs non-numériques)
  + throw `RangeError` si absent. Appliqué aux 2 handlers `etablissements_finess_in_radius`
  et `professionnels_in_radius`. `reverse_geocode` garde sa sémantique laxiste
  `Number() + Number.isFinite()` (documenté dans la JSDoc).
- **`isBotNoiseEvent(event)`** + **`beforeSendEvent(event)`** + **`sanitizeEventHeaders(event)`**
  exportés dans `api/_lib/sentry.ts`. Pipeline `beforeSend` :
  1. Drop si `tags['mcp.method'] === 'handler_root'` ET message matche
     `BOT_NOISE_PATTERNS` (6 entrées : `Cannot read prop`, `Cannot destructure prop`,
     `Cannot convert undefined or null`, `is not iterable`, `is not a function`,
     `Unexpected token`).
  2. `console.warn` distinctif au drop (observabilité Vercel JSON logs, anomaly
     detection possible via grep `bot-noise event`).
  3. Sinon, sanitize headers via clone immutable (pas de mutation in-place).
- **`SENSITIVE_HEADER_NAMES`** : 9 headers droppés (OWASP + infra Vercel/AWS) :
  `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`,
  `x-csrf-token`, `x-xsrf-token`, `x-amz-security-token`, `x-vercel-protection-bypass`.
  Match case-insensitive.
- **Stubs MCP `resources/list`** → `{ resources: [] }` et **`prompts/list`** →
  `{ prompts: [] }`. Déclarés dans `initialize.capabilities` aux côtés de `tools`
  (`listChanged: false`). Supprime les warnings Smithery ranker + les `-32601`
  côté clients qui sondent ces capacités après initialize.

### Modifié

- **24 validators caller-fault** : `throw new Error` → `throw new RangeError`.
  Sites : `src/territoire/communes.ts:95` (FRANCE-DATA-MCP-2 root cause),
  `src/sante/dinum.ts` (5 sites `searchEntreprises` + `getEntrepriseBySiren`),
  `src/sante/finess.ts:134` (`searchEtablissementsFiness`), `src/sante/finess-db.ts:142`
  (`getFinessByNumFiness` via `assertValidNumFiness` réutilisé), `api/tools.ts`
  (~16 sites : `parseFamilles` 2×, `parseStringArray` 3×, handlers 11×).
- **`getFinessByNumFiness`** utilise désormais `assertValidNumFiness` (helper
  shared dans `db-helpers.ts`, déjà adopté par `cross-source.ts`). Élimine la
  régex dupliquée + bonus `.trim()` sur l'input. Message d'erreur uniforme.
- **`sanitizeEventHeaders`** retourne maintenant un clone (spread `{ ...event, request: {...} }`)
  au lieu de muter l'event d'entrée. Idempotent si appelé plusieurs fois par Sentry SDK.
- **`initialize.capabilities`** : ajout de `resources: { listChanged: false }`
  et `prompts: { listChanged: false }`. Si une vraie ressource/prompt est
  ajoutée plus tard, basculer `listChanged: true` (spec MCP).

### Tests

- 603 tests verts (598 → 603, +5 nets). Nouveaux :
  - `sentry.test.ts` : tests `isBotNoiseEvent` (6 patterns + edge cases),
    `beforeSendEvent` pipeline (drop, log warn, immutability, sanitize),
    `SENSITIVE_HEADER_NAMES` coverage (proxy/csrf/cloud auth + case-insensitive).
  - Régressions RangeError sur `searchCommunes`, `searchEntreprises`,
    `getEntrepriseBySiren`, `getFinessByNumFiness`.
- `tsc` clean sur `tsconfig.json` + `tsconfig.api.json`.

### Discipline post-fix appliquée

- **`/simplify`** (3 agents reuse/quality/efficiency) → 7 findings appliqués :
  `assertValidNumFiness` réutilisé, `requireLonLatStrict` factorisé, patterns
  étendus (3 ajoutés), immutability clone, log warn drop, em-dashes corrigés
  (5 sites), JSDoc trompeur retiré.
- **`/review` pass 1** (3 agents) → 4 findings appliqués : JSDoc orpheline
  (`categorieCodesFromArgs` qui flottait au-dessus de `requireLonLatStrict`),
  `SENSITIVE_HEADER_NAMES` élargi de 3 → 9 entrées (OWASP + Vercel + AWS),
  commentaire `beforeSend` redondant retiré, test redondant `sans tags` supprimé.
- **`/review` pass 2** (2 agents) → **VERDICT GO COMMIT**. 6 nits LOW
  backloguées V0.7.4 (log warn truncate, chained exceptions, `nextCursor` stubs,
  pattern `Unexpected end of JSON input`, audit `coerceNumber` RangeError).

## [0.7.2] — 2026-05-12

**Sentry error monitoring + wrapper npm `france-data-mcp` + sanitization
credentials.**

- Sentry `@sentry/node` 10.x sur l'endpoint MCP public. Capture des 500
  internes uniquement (pas de tracing). No-op transparent si `SENTRY_DSN`
  absent. Helper `reportInternalError` centralise console.error + emit +
  capture sur 4 callsites. Try/finally global pour `flushSentry`, catch root
  pour exceptions hors-boucle (invariant "100% des 500 capturés").
- Wrapper npm `bin/cli.ts` forwarde stdio NDJSON → endpoint HTTPS Vercel
  pour les clients MCP qui ne supportent pas HTTP distant (Claude Desktop).
  `npx france-data-mcp`. Override `FRANCE_DATA_MCP_URL` pour miroir privé.
- Source de vérité unique pour la version : `src/core/version.ts`.
- `sanitizeReason(reason)` : redact des credentials dans les messages d'erreur
  fetch (Node 22 TypeError contient l'URL userinfo complète).
- 586 tests verts (525 → 586, +61).

## [0.7.1] — 2026-05-12

**Fallback INSEE multi-sites + optimisation rate limit reconcilier**

### Ajouté

- **`lookupSiretsBySirenViaInsee(siren)`** dans `src/sante/insee-sirene.ts` :
  nouveau helper qui interroge l'endpoint de recherche SIRENE V3.11
  `GET /siret?q=siren:{siren}&nombre=1000`. Retourne
  `LookupResult<{ etablissements: EtablissementSireneDetail[] }>`. No-op
  gracieux sans clé INSEE (not_found avec message). 404 → not_found.
  401/5xx/timeout → throw (cohérent convention V0.6.x). Signal
  `console.warn` si `header.total > 1000` (pagination V0.7.2 backlogée).
- **`toEtablissementSireneDetail`** exportée (était privée) pour réutilisation
  par le nouveau helper sans duplication du mapper.
- **`SiretCandidate.raison_sociale_ul: string | null`** : nouveau champ
  optionnel sur l'interface `SiretCandidate` (non-breaking). Populé depuis
  `nomComplet` DINUM ou `raisonSocialeUniteLegale` fallback INSEE. Permet à
  `reconcilierFinessSirene` d'éviter des appels `/siret/{siret}` redondants.
- **P2.2 — Tool MCP `finess_sirene_coverage_in_radius`** (25e tool du serveur) :
  compare la couverture du référentiel FINESS DREES (sites physiques agréés)
  au référentiel SIRENE DINUM (SIRET physiques actifs au NAF cible) dans un
  rayon géographique. Résout le biais méthodologique où comparer N sites FINESS
  à M unités légales DINUM était mathématiquement incohérent. Algorithme :
  `getFinessInRadius` → `reverseGeocode` → département → `searchEntreprises` →
  `getEntrepriseBySiren` (cap `maxUnitesLegales`, Promise.allSettled) → filtre
  Haversine SIRET physiques actifs du NAF cible → matching greedy Dice ≥ 0.7.
  Retourne `coverage_ratio`, `matched_count`, `finess_only_count`,
  `sirene_only_count`, samples top 10 par catégorie, `methodology` LLM-friendly
  et `caveats[]` (discipline zéro overclaim). Nouveaux fichiers :
  `src/sante/coverage.ts` (module métier) + `src/sante/coverage.test.ts`.

### Modifié

- **`resolveSiretsForFiness`** (`src/sante/siret-resolver.ts`) : après le
  `Promise.allSettled` DINUM, fallback automatique `lookupSiretsBySirenViaInsee`
  pour les SIREN dont `enrichmentStatus === "partial"` UNIQUEMENT. Les
  établissements INSEE sont mergés via `mergeOrInsertDinumCandidate`. Erreurs
  de fallback collectées dans `dinum_errors` avec status discriminé
  (`rejected` / `not_found` / `config_missing`) et mention `insee_fallback` —
  pas de propagation d'exception (graceful degradation). Pour
  `enrichmentStatus === "failed"` : pas de fallback INSEE (rate limit), mais
  une entrée `dinum_errors` avec status `enrichment_failed` est poussée pour
  signaler au caller que le siège seul est listé alors qu'un retry serait
  justifié (discipline observabilité — pas de panne DINUM silencieuse).
- **`DinumLookupError["status"]`** étendu : ajout de `"config_missing"` (clé
  INSEE absente — distinct de `not_found` qui signifie "vrai SIREN absent
  SIRENE") et `"enrichment_failed"` (DINUM second appel KO — retry second
  appel justifié, distinct de `rejected` = premier appel KO).
- **`formatDinumDiag`** (`src/sante/cross-source.ts`) : discrimination des
  préfixes — `⚠ DINUM erreurs` pour `rejected` / `not_found` / `ambiguous` /
  `enrichment_failed` (vrais incidents data) vs `⚠ Config serveur` pour
  `config_missing` (problème admin déploiement, pas une absence de donnée).
- **`mergeOrInsertDinumCandidate`** : paramètre `nomComplet: string | null`
  ajouté (défaut `null` — non-breaking). Popule `raison_sociale_ul` sur le
  candidat inséré ou enrichi.
- **`reconcilierFinessSirene`** (`src/sante/cross-source.ts`) : séparation en
  deux branches avant les appels INSEE. `dinumEnriched` (candidats avec
  `raison_sociale_ul !== null` et `adresse_libelle !== null`) : scores calculés
  directement depuis DINUM, zéro appel `/siret/{siret}`. `inseeRequired`
  (candidats RPPS-only) : comportement V0.7.0 préservé. Économie ~÷5 sur le
  rate limit INSEE 30/min sur les FINESS multi-sites.

### Tests

- 40 nouveaux tests unitaires (525 → 565 verts) :
  - `insee-sirene.test.ts` : 7 tests `lookupSiretsBySirenViaInsee`
    (no-op, URL/header, 404, 5xx throw, 200 liste, réponse vide, warn >1000)
  - `cross-source.test.ts` : 4 tests fix V0.7.1 (pin Biogroup Bd Bizet,
    pas de fallback si success, not_found gracieux, 5xx gracieux) + 3 tests
    P2.3 (all DINUM-enriched zéro INSEE, mixed 1 appel, all RPPS-only préservé)
  - `coverage.test.ts` (P2.2) : 5 tests (cas heureux 3F/3S, FINESS vide,
    SIRENE vide, truncated maxUL=2, dinum_errors rejected sans crash)

### Cas reproductible corrigé

`verifier_site_actif("590048997")` (Biogroup Bd Bizet, fermé 2024-02-16)
retournait `verdict_site: "indetermine"` car DINUM retournait `partial` pour
ce SIREN 38 sites et ne listait que le siège actif. Retourne désormais
`verdict_site: "ferme"` + `best_match.siret = "50781594200218"`.

## [0.7.0] — 2026-05-11

**Pivot SIRET élargi + dual verdict site/groupe + discipline observabilité — breaking**

Refonte des helpers cross-source pour capter les **SIRET fermés invisibles
côté DREES** (cas reproductible : FINESS 590048997 LABORATOIRE SECONDAIRE
DIAGNOVIE BD BIZET, fermé SIRENE depuis 2024-02-16 mais toujours actif DREES).
La cascade RPPS → DINUM + scoring d'adresse Dice ramène désormais TOUS les
SIRET du SIREN parent et identifie le SIRET physique du site, pas juste le
SIRET du siège employeur déclaré par les PS.

Bug critique corrigé sur l'API SIRENE V3.11 `/siret/` : `raisonSocialeUniteLegale`
retournait le SIREN brut au lieu du nom (ex: "267500452" au lieu d'"AP-HP",
"301160750" au lieu de "CLINEA"). Le mapper cherchait dans
`uniteLegale.periodesUniteLegale[]` qui n'existe que sur l'endpoint `/siren/`,
pas `/siret/` (qui expose les champs à plat). Touchait `etablissement_by_siret`
et tous les helpers cross-source. Régression test couvre les 2 shapes
(personnes morales + entrepreneurs individuels).

### Ajouté

- **`src/sante/siret-resolver.ts`** : nouveau module qui résout les SIRET
  candidats pour un FINESS via cascade RPPS → DINUM. Expose
  `SiretResolution` avec `candidates` enrichis (score adresse + état actif +
  source `rpps` / `dinum_address_match`), `best_match` (= SIRET physique le
  plus probable, threshold 0.6), `sirens_explored`, `sirens_actif`,
  `dinum_errors` (`rejected` / `not_found` / `ambiguous`).
- **`src/sante/address-match.ts`** : primitives partagées
  `diceCoefficient` + `normalizeForCompare` (NFD + lowercase + ponctuation
  + collapse whitespace) + `buildFinessAdresseLibelle`. Élimine la
  divergence d'algo entre cross-source et siret-resolver.
- **`src/core/freshness.ts`** : helper `withFreshness(result, includeFreshness,
  sources)` qui injecte `data_freshness` (filtré par sources) dans le payload
  quand `include_freshness: true`. Graceful degradation : si
  `getDataFreshness` throw, injecte `data_freshness_error` sans casser le tool.
- **`include_freshness: boolean` (default false)** opt-in sur **12 tools**
  FINESS / RPPS / Ameli : `etablissements_finess_in_radius`,
  `etablissements_finess_by_categorie`, `etablissement_by_finess`,
  `professionnels_in_radius`, `professionnels_par_specialite_dept`,
  `lister_specialites_ameli`, `lister_types_ps_ameli`,
  `professionnels_rpps_in_radius`, `professionnels_rpps_par_dept`,
  `rpps_dans_etablissement`, `rpps_search_by_name`, `professionnel_by_rpps`
  (uniquement sur path `source: "db"`).
- Régression tests : 3 nouveaux scénarios `verifierSiteActif` (cas Bd Bizet
  fermé / site actif / address no-match), 3 tests `historiqueEtablissement`
  / `reconcilierFinessSirene` sur `status: all_sirene_failed` vs
  `all_sirene_not_found` vs propagation `dinum_errors`. 7 tests pour
  `lookupPractitionerByRpps` discriminated result, 3 tests pour la vraie
  shape SIRENE V3.11 `/siret/` à plat.

### Modifié — **BREAKING**

- **`verifierSiteActif`** retourne désormais `{ candidates, best_match,
  sirens_explored, dinum_errors, verdict_site, verdict_groupe, explication }`
  au lieu de `{ siret_candidates, verdict, explication }`. Les
  `VerdictSite` / `VerdictGroupe` sont distincts (`actif` / `ferme` /
  `indetermine`) — un site peut être fermé tandis que son groupe (SIREN)
  reste actif. L'ancien `VerifierVerdict` (6 valeurs) est supprimé.
- **`historiqueEtablissement`** ajoute `dinum_errors` + `status`
  (`success` / `partial` / `all_sirene_failed` / `all_sirene_not_found`).
  Pivot SIRET élargi via le resolver — capture les SIRET fermés invisibles
  côté RPPS.
- **`reconcilierFinessSirene`** ajoute `dinum_errors` + `status` aligné sur
  `historiqueEtablissement`. Pivot SIRET élargi.
- **`lookupPractitionerByRpps`** retourne désormais un
  `AnsFhirLookupResult` discriminé (`{ found: true, practitioner }` ou
  `{ found: false, status: "no_key" | "invalid_format" | "not_found" |
  "api_error", message }`) au lieu de `AnsFhirPractitioner | null`.
  Le caller distingue désormais "clé absente" / "format rejeté" / "PS
  absent ANS" / "panne ANS" — avant V0.7.0, les 4 cas renvoyaient `null`
  indifféremment, ce qui mentait au caller LLM (`api_error` ressemblait à
  `not_found`). Handler MCP `professionnel_by_rpps` propage le `status`
  dans le payload `ans_fhir_status`.

### Corrigé

- **SIRENE V3.11 `/siret/` mapper** : `pickUniteLegaleFields` gère les 2
  shapes de `uniteLegale` (champs à plat sur `/siret/`, dans
  `periodesUniteLegale[]` sur `/siren/`). Avant : `raisonSocialeUniteLegale`
  retournait le SIREN brut sur tout SIRET requêté. Bug confirmé sur 3
  catégories non-bio (AP-HP hôpital public, CLINEA cliniques privées,
  ARPAVIE EHPAD associatif).
- **`withFreshness`** ne fait plus crasher un tool entier si le freshness
  lookup `getDataFreshness` throw (ingest_log down / RLS broken /
  network) — injecte `data_freshness_error` et préserve la donnée métier.
- **`siret-resolver`** log `console.warn` + status discriminé
  (`rejected` / `not_found` / `ambiguous`) sur tout lookup DINUM échoué.
  Avant : les `not_found` étaient silencieusement absorbés dans le
  `dinum_errors` array sans `console.error`, masquant les dégradations
  systémiques en prod.
- **Explication `verifier_site_actif`** : suffix `dinumDiag` injecté dans
  TOUTES les branches (avant : seulement quand `verdict_site === "indetermine"`),
  pour que le caller voit toujours qu'un SIREN a échoué même si le site
  est confirmé actif/fermé.

### Supprimé

- `VerifierVerdict` (6 valeurs `indetermine_pas_de_siret` /
  `indetermine_pas_de_cle_insee` / etc.) — remplacé par les deux
  `VerdictSite` / `VerdictGroupe` orthogonaux.
- `SiretVerification` (helper interne de l'ancien shape) — remplacé par
  `SiretCandidate` du resolver.
- `diceCoefficient` exporté de `cross-source.ts` — déplacé vers
  `address-match.ts` (export public préservé).

## [0.6.2] — 2026-05-11

**Croisement multi-source FINESS ↔ RPPS ↔ SIRENE — 3 nouveaux tools de réconciliation**

Cette version conclut le cycle V0.6 (7 nouveaux tools ajoutés en cumulé) en
livrant les primitives de croisement multi-source. Détecte les divergences
factuelles entre référentiels FINESS DREES (bimestriel), RPPS / Annuaire
Santé ANS (mensuel) et SIRENE INSEE V3.11 (live). Aucune interprétation
métier : les tools renvoient les faits, le caller décide.

### Ajouté

- **`compare_raison_sociale_finess_vs_rpps(num_finess)`** : compare la raison
  sociale FINESS DREES vs RPPS / Annuaire Santé ANS pour un même `num_finess`.
  Retourne `exact_match` / `divergent_after_normalization` / `rpps_absent`.
  Utile pour détecter les rebrandings post-M&A que FINESS n'a pas encore
  propagés. Pas d'interprétation : le tool ne dit pas qui a racheté qui.
- **`historique_etablissement(num_finess)`** : reconstitue la timeline
  complète (toutes les périodes administratives) d'un établissement via
  SIRENE INSEE V3.11 pour chaque SIRET candidat trouvé en RPPS. Permet
  d'identifier la date de fermeture exacte d'un SIRET encore listé actif
  côté FINESS, ou de comprendre une cascade de rebrandings via les
  changements de `enseigne1Etablissement`.
- **`reconcilier_finess_sirene(num_finess)`** : calcule un score de cohérence
  Sørensen-Dice (sur bigrammes) entre FINESS DREES et SIRENE pour chaque
  SIRET candidat. Trois sous-scores (nom 0.5, adresse 0.4, téléphone 0.1)
  + verdict brut `match` (≥0.8) / `partial` (0.5..0.8) / `mismatch` (<0.5).
  Algorithme public (Sørensen-Dice depuis 1948), aucune valeur propriétaire.
  Le champ `skipped[]` expose les SIRET qu'on n'a pas pu réconcilier
  (lookup SIRENE rejected ou not_found) avec la raison.
- **`lookupSiretHistoriqueViaInsee(siret)`** côté lib : variante de
  `lookupSiretViaInsee` qui retourne en plus les `periodes` historiques
  triées chronologiquement (timeline complète actif/fermé/NAF/enseigne).

### Modifié

- Boucles de lookup INSEE parallélisées via `Promise.allSettled` dans
  `verifierSiteActif` / `historiqueEtablissement` / `reconcilierFinessSirene` :
  p99 latency divisée par N (typiquement N ≤ 3 SIRET candidats).
- Helper `assertValidNumFiness` factorisé dans `src/sante/db-helpers.ts`
  (élimine 4 duplications du regex `/^\d{9}$/` côté cross-source).
- 5 handlers MCP cross-source : `throw new Error` → `throw new RangeError`
  pour input manquant (cohérence convention JSON-RPC -32602).

## [0.6.1] — 2026-05-11

**`data_freshness` + `verifier_site_actif` : observabilité fraîcheur dump + détection SIRET fermé**

Réponse à un besoin évident : un agent LLM ne peut pas juger de la fiabilité
d'un résultat sans savoir QUAND la dernière ingestion s'est terminée. Et
FINESS DREES garde parfois actifs des SIRET fermés depuis 1-2 mois côté
SIRENE — il fallait un tool pour trancher.

### Ajouté

- **`data_freshness`** : retourne pour chaque source DB-backed (FINESS, Ameli,
  RPPS) le `last_success_at` ISO, `last_success_row_count`, `last_attempt_at`,
  `staleness_days`, `cadence_hint`. Cache mémoire 5 min côté serveur pour ne
  pas marteler `ingest_log` à chaque appel MCP. Helper `getDataFreshness()`
  dans `src/storage/ingest-log.ts`.
- **`verifier_site_actif(num_finess)`** : croise FINESS DREES ↔ RPPS
  (pivot SIRET) ↔ SIRENE INSEE V3.11. Verdict consolidé `actif` / `ferme` /
  `indetermine_pas_de_siret` / `indetermine_pas_de_cle_insee` /
  `indetermine_insee_unreachable` / `indetermine_sirene_partiel`. Quand
  `num_finess` est absent de FINESS DREES, retourne `LookupResult.not_found`.
  Helper `verifierSiteActif()` dans `src/sante/cross-source.ts` (nouveau
  module dédié au croisement multi-source, brick par brick).

## [0.6.0] — 2026-05-11

**`etablissement_by_siret` + `rpps_search_by_name` : 2 primitives de lookup manquantes**

L'audit de la couverture des tools a révélé 2 manques évidents : pas de
lookup unitaire par SIRET (alors qu'on l'a par SIREN et par num_finess), et
pas de recherche RPPS par identité (alors qu'on a radius, dept+spécialité,
et par FINESS). Comble.

### Ajouté

- **`etablissement_by_siret(siret)`** : lookup SIRET via SIRENE INSEE V3.11
  (`/siret/<siret>`). Retourne `LookupResult<EtablissementSireneDetail>`
  avec raison sociale unité légale, enseigne, NAF, dates création/fermeture,
  statut actif, adresse complète, tranche d'effectif. Pas de coords (endpoint
  INSEE ne les renvoie pas — géocoder côté caller via `geocode_adresse`).
  Si `INSEE_SIRENE_API_KEY` non configurée, retourne `not_found` avec message
  orienté config plutôt que de throw.
- **`rpps_search_by_name(nom, prenom?, departement?)`** : recherche fuzzy
  trigram (pg_trgm) sur la table RPPS. Score `match_score` ∈ [0..1] dans
  chaque résultat. Default catégorie `[C]` (Civil seul, cohérent avec les
  3 autres tools RPPS) ; flags `include_etudiants` + `include_agents_publics`
  pour étendre. Migration `supabase/migrations/20260511T100000_rpps_search_by_name.sql`
  ajoute extension `pg_trgm`, index GIN trigram sur `lower(nom)` et
  `lower(prenom)`, et RPC `rpps_search_by_name(p_nom, p_prenom, p_departement,
  p_categorie_codes, p_limit)`.

## [0.5.8] — 2026-05-11

**Hotfix : crash `Cannot read properties of null (reading 'replace')`**

Bug bloquant introduit silencieusement : l'API DINUM renvoie `null` (pas
`undefined`) pour les coordonnées GPS quand un établissement n'est pas
géocodé. Le helper `parseLooseNumber` ne distinguait pas les deux cas, et
crashait sur le `.replace(",", ".")`. Symptômes observés en prod : crash
sur `naf="8690B" + q="biogroup"` et sur `q="eurofins"` seul.

### Corrigé

- `parseLooseNumber` dans `src/core/coords.ts` accepte maintenant `null`
  en plus de `undefined`. Le type d'input devient `string | number | null
  | undefined` pour refléter la réalité runtime de l'API DINUM.
- Type `ApiSiege.latitude`/`longitude` dans `src/sante/dinum.ts` ajusté
  pour autoriser `null` (alignement TS/runtime).
- 8 tests de régression dans `src/core/coords.test.ts` (nouveau fichier).

## [0.5.7] — 2026-05-11

**Garde-fous publics : rate limit + observabilité structurée sur l'endpoint MCP**

Avant cette version, `https://france-data-mcp.vercel.app/mcp` était totalement
ouvert et sans logging structuré. Un scraper agressif (ou un bot d'indexation
mal configuré) pouvait faire exploser la facture Vercel/Supabase, et il n'y
avait aucun moyen de distinguer trafic humain vs trafic bot dans les logs ops.
Cette version pose les fondations minimales avant le lancement public
(Smithery + listings MCP).

### Ajouté
- **Rate limit 60 req/min par IP sur `tools/call`** (`api/_lib/rate-limit.ts`).
  Backend principal : Upstash Redis sliding window via REST (latence ~50 ms
  depuis Vercel Frankfurt). Fallback in-memory `Map<string, bucket>` cappé à
  10 000 IPs distinctes par instance chaude — déclenché si les env Upstash
  sont absentes OU si l'appel Upstash throw. Politique fail-open documentée :
  un blip Redis ne casse pas l'endpoint pour tous les users.
- **Logging JSON structuré par requête** (`api/_lib/observability.ts`).
  Une ligne par sous-requête JSON-RPC avec `ts`, `component`, `method`, `tool`,
  `ip_hash`, `user_agent`, `duration_ms`, `status`, `outcome` (union fermé
  `success | rate_limited | not_found | bad_request | internal_error`) et
  `extra` (champs custom). Niveau auto via `levelFromStatus()` : ≥500 →
  `console.error`, ≥400 → `console.warn`, sinon `console.log`. Vercel logs
  capture stdout/stderr ; chaque ligne JSON est aggregable jq/BigQuery/Datadog.
- **Variables d'env (toutes optionnelles)** dans `.env.example` :
  `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
  `RATE_LIMIT_PER_MINUTE` (default 60), `RATE_LIMIT_ENABLED` (default true,
  `false` désactive complètement pour dev local).
- **Émission d'event sur HTTP 405 / 400 early reject** : un client mal
  configuré (GET ou POST vide) apparaît désormais dans les logs structurés
  avec `outcome: "bad_request"`. Permet d'agréger le bruit côté ops et de
  détecter un DoS log-silent.
- **`scripts/smoke-mcp.ts`** : smoke test local du handler MCP (handshake +
  rate limit + batch JSON-RPC partiel). Exécutable via
  `pnpm exec tsx scripts/smoke-mcp.ts`.
- 31 tests unitaires : `api/_lib/rate-limit.test.ts` (16 tests : extractIp
  anti-spoofing, hashIp stable, getRateLimitPerMinute, checkRateLimit
  désactivé/in-memory), `api/_lib/observability.test.ts` (15 tests :
  extractUserAgent, format payload, niveau de log, protection canoniques,
  serialize-safe sur objet circulaire).

### Sécurité
- **CRITICAL `extractIp` anti-spoofing** — le réflexe naïf est de prendre le
  premier segment de `x-forwarded-for`, mais ce header est trivialement
  spoofable côté client (Vercel APPEND la vraie IP edge en queue, pas en
  tête). Implémentation finale : prioriser `x-real-ip` (single-value posé
  par l'edge Vercel, non-spoofable), fallback sur le DERNIER segment non
  vide de `x-forwarded-for`, fallback final `socket.remoteAddress`. Test
  explicite : `x-forwarded-for: "1.1.1.1, 203.0.113.42"` → on prend bien
  `203.0.113.42`.
- **`extra` ne peut écraser AUCUN champ canonique** — le spread de
  `event.extra` est placé AVANT les champs canoniques (`ts`, `component`,
  `method`, `tool`, `ip_hash`, `user_agent`, `duration_ms`, `status`,
  `outcome`) dans le payload final. Garantie testée : un caller malveillant
  ne peut pas envoyer `extra: { status: 999, outcome: "spoofed" }` pour
  polluer les agrégations ops.
- **IP hashée SHA-256 tronquée 16 chars** avant tout log/stockage Redis
  (zéro IP en clair persistée, RGPD-friendly).

### Robustesse
- **Throttle log Upstash par signature d'erreur** — un outage Upstash 1 h
  émettrait normalement des centaines de milliers de lignes
  `console.error` (1 par tools/call rate-limité). On limite à 1 ligne par
  minute PAR SIGNATURE d'erreur (`Map<string, number>`) : si l'erreur passe
  de `ECONNRESET` (blip réseau) à `WRONGPASS` (token révoqué), le second
  mode loggue immédiatement plutôt que d'être masqué par le throttle du
  premier.
- **`serializeSafe` pour `JSON.stringify(payload)`** — si `extra` contient
  un objet circulaire (Error avec `cause` self-référencée, par ex.), on
  émet un payload dégradé (champs canoniques seuls + `log_serialize_error`)
  plutôt que de throw et perdre toute la ligne.
- **Guard `tool.handler() === undefined`** — `JSON.stringify(undefined)`
  retourne la string `"undefined"` (pas un JSON valide), qui passait
  silencieusement au client MCP comme `text: undefined`. Désormais retourne
  `-32603 Tool X returned no value` + log `outcome: "internal_error"`.
- **Distinction `malformed_request` vs `unknown`** dans le batch loop catch
  — permet d'isoler les payloads cassés (request null ou non-objet) des
  pannes internes.

### Architecture
- **Rate limit appliqué UNIQUEMENT sur `tools/call`** — les méthodes meta
  `initialize`, `tools/list`, `ping`, `notifications/initialized` restent
  libres. Sinon le handshake MCP casse pour les clients qui
  re-`tools/list` souvent (Claude Desktop refresh périodique, Cursor reload,
  etc.). Le rate limit existe pour protéger les ressources Supabase, pas
  le handshake stateless.
- **Helper `emit()` unifié** dans `api/mcp.ts` — un seul site de log par
  sous-requête JSON-RPC (vs 8 invocations dupliquées avant
  refactorisation), garantit `durationMs`/`ipHash`/`userAgent` toujours
  présents.

### Modifié
- `api/mcp.ts` : branchement rate limit + logging, refactor `emit()`,
  `extractIp`/`hashIp`/`extractUserAgent` posés en `ctx` une fois par
  requête HTTP, cascade `isClientError` → `if/else` explicite.
- `package.json` : ajout deps `@upstash/ratelimit ^2.0.8`,
  `@upstash/redis ^1.38.0`.
- `.env.example` : documentation des 4 nouvelles variables d'env Upstash /
  rate limit.

### Notes opérationnelles
- Sans `UPSTASH_REDIS_REST_*` configurés en prod Vercel, le rate limit tombe
  sur le fallback in-memory : protège les bursts dans une instance chaude
  unique, **pas les flood distribués sur plusieurs instances serverless en
  parallèle**. Recommandation forte : créer une base Upstash gratuite
  (Frankfurt eu-west-1) et configurer les 2 env vars avant le lancement
  public.
- Aucun argument tool n'est loggé par défaut (sécurité). Pour activer pour
  debug ponctuel, créer un flag `LOG_TOOL_ARGS=true` plutôt que de l'activer
  en dur.
- 429/429 tests verts (398 unit + 31 nouveaux rate-limit/observability),
  tsc clean, Biome clean.

## [0.5.6] — 2026-05-10

**Canary RPPS — remplacement des 3 IDNPS placeholder par des référents stables**

Les 3 IDNPS placeholder seedés en V0.5.0 (`81000964799`, `00000000001`,
`99999999999`) faisaient remonter `canary missing: …` à chaque run d'ingestion
RPPS — ils étaient intentionnellement choisis pour ne pas matcher (sentinel),
en attendant une migration corrective post-1er-run prod. Cette migration les
remplace par 3 IDNPS référents identifiés en prod le 2026-05-10 via le serveur
MCP france-data-mcp lui-même.

### Critères de sélection
- **Couverture géographique** : 1 PS Paris (75), 1 PS Aix-en-Provence (13),
  1 PS DOM Réunion (974). Permet de détecter une régression d'ingestion
  ciblée sur un seul périmètre géographique (ex: parser cassé sur un format
  d'adresse DOM).
- **Couverture professionnelle** : 1 Médecin (code 10), 1 Infirmier (code 60),
  1 Pharmacien (code 21) — les 3 plus grosses populations RPPS.
- **Stabilité** : tous rattachés à des structures établies (CHU public, CH
  intercommunal, officine titulaire) — probabilité de radiation faible sur
  l'horizon de vie de la migration.
- **Catégorie** : Civil (`C`) pour les 3, aligné sur le default V0.5.5 du
  filtre `categorieCodes`. Sourcing d'un PS Agent public (`M`) backloggé —
  aucun candidat trouvé via le sample MCP du 2026-05-10.

### Modifié
- `supabase/migrations/20260510T050000_rpps_canary_seeds_v056.sql` : INSERT
  des 3 référents EN PREMIER puis DELETE des 3 placeholders V0.5.0 (ordre
  inversé pour éliminer toute fenêtre où la table `ingest_canary_targets`
  serait vide pour `source='rpps'` et où `check_ingest_canary` retournerait
  silencieusement `[]`). Bloc DO + RAISE NOTICE/WARNING pour traçabilité
  dans les logs Supabase (`purged % rows, expected 0 or 3`).
- `src/sante/rpps-db.ts` : regex `getRppsById` `/^\d{11}$/` → `/^\d{11,12}$/`
  pour accepter le format IDNPS moderne (12 chars avec préfixe `81` Type
  d'identifiant PP) ET legacy (11 chars). **Bug pré-existant V0.5.0 → V0.5.5
  révélé par V0.5.6** : tous les vrais IDs en base font 12 chars, donc le
  tool MCP `professionnel_by_rpps` throw RangeError sur tout vrai ID. Aucun
  test ne couvrait ce path d'où l'invisibilité.
- `api/tools.ts` : pattern JSON Schema `^\\s*\\d{11}\\s*$` →
  `^\\s*\\d{11,12}\\s*$`, descriptions et messages d'erreur alignés
  (« 11 ou 12 chiffres »).
- `src/sante/ans-fhir.ts` : doc IDNPS « 11 chars » → « 11 ou 12 chars ».

### Ajouté
- `src/sante/rpps-db.test.ts` : 7 nouveaux cas Vitest verrouillant
  (a) le format des 3 IDNPS canary V0.5.6 via parse migration SQL,
  (b) l'ordre INSERT-puis-DELETE de la migration,
  (c) le contrat regex `getRppsById` (11 ET 12 chars acceptés, 10 et
  13 chars rejetés, trim whitespace).

## [0.5.5] — 2026-05-10

**Correction nomenclature catégorie professionnelle RPPS — alignée sur ANS TRE_R09**

V0.5.0 → V0.5.4 documentaient et exposaient des codes catégorie fictifs
(`R` Retraité, `S` Suspendu, `D` Décédé) hérités d'une projection ADELI
historique jamais vérifiée contre la source officielle. Validation empirique
post-1er-run V0.5.1 (10 mai 2026, `SELECT GROUP BY` sur `rpps`) : la base ne
contient que **3 codes** (`C` Civil ~97,2 %, `E` Étudiant ~2,5 %, `M` Agent
public ~0,3 %). La nomenclature ANS officielle [TRE_R09](https://mos.esante.gouv.fr/NOS/TRE_R09-CategorieProfessionnelle/)
confirme : 4 codes au total, dont `F` (« Fonctionnaire d'État ou de
collectivité locale ») déprécié 2026-02-23 et fusionné dans `M`. Et le
fichier ANS `PS_LibreAcces_Personne_activite` est pré-filtré aux PS actifs
à la source (cf. DSFT v3.1 §5.1.2) — aucun retraité, suspendu, radié ou
décédé n'a jamais été en base. La notion d'« inactif » que portait V0.5.x
n'existait donc pas dans cette extraction.

### Breaking change MCP
- Param `include_inactifs: boolean` retiré des 3 tools RPPS query
  (`professionnels_rpps_in_radius`, `professionnels_rpps_par_dept`,
  `rpps_dans_etablissement`).
- Remplacé par 2 flags granulaires :
  - `include_etudiants: boolean = false` — ajoute le code `E` au filtre
    (internes, externes, élèves IDE/SF).
  - `include_agents_publics: boolean = false` — ajoute le code `M` au
    filtre (PH titulaires, médecins militaires SSA, médecins inspecteurs
    ARS, médecins conseils CNAM, médecins scolaires, médecins PMI).
- Default = `[C]` Civil seul (libéraux + salariés privés + hospitaliers
  contractuels). Ancien default V0.5.x = `[C, M]` mélangeait droit privé
  et fonction publique sans flag possible pour dissocier.

### Modifié
- `src/sante/rpps-db.ts` :
  - Constantes `CATEGORIE_CODES_ACTIFS` / `CATEGORIE_CODES_TOUS_STATUTS`
    supprimées.
  - Nouveaux exports `CATEGORIE_CODE_CIVIL`, `CATEGORIE_CODE_ETUDIANT`,
    `CATEGORIE_CODE_AGENT_PUBLIC`, `CATEGORIE_CODES_OFFICIELS`,
    `CATEGORIE_CODES_DEFAUT`.
  - Nouvelle fonction publique `buildCategorieCodes({ includeEtudiants,
    includeAgentsPublics })` — source unique pour la traduction flags MCP →
    array SQL, consommée par les 3 handlers tools.
- `api/tools.ts` : descriptions tools réécrites avec la vraie nomenclature
  (libellé `M` = Agent public, pas Militaire) et un lien vers la table de
  référence ANS. Hint partagé `RPPS_INCLUDE_CATEGORIES_HINT`.
- Mig `20260510T040000_rpps_v055_categorie_codes_default_civil.sql` :
  - `rpps_categorie_match` : default cardinality=0 → `IN ('C')` au lieu de
    `IN ('C','M')`. `OR IS NULL` conservé en défense.
  - `rpps_par_specialite_dept` (V0.5.4 EXECUTE format) : default interne
    `COALESCE(NULLIF(...), ARRAY['C'])` au lieu de `ARRAY['C','M']`. Aucune
    autre modif (signature inchangée, performance V0.5.4 préservée).
- README.md / README.en.md : nouvelle table « Filtre catégorie
  professionnelle (V0.5.5) » avec les 3 codes officiels, leurs périmètres
  et leur volumétrie observée. Mention explicite : la base est pré-filtrée
  aux PS actifs à la source ANS.

### Ajouté
- `src/sante/rpps-db.test.ts` : 8 cas Vitest unit pour les nouvelles
  constantes et `buildCategorieCodes`. Verrouille le contrat (default
  Civils, jamais d'array vide, codes fictifs R/S/D rejetés, code F
  déprécié rejeté).

### Garde-fou runtime contre l'ancien flag
Pour éviter qu'un caller V0.5.4 (ou un cache LLM tools/list désynchronisé)
continue de passer `include_inactifs` et reçoive silencieusement un
sous-ensemble (`[C]` au lieu de `[C, M]` historique), `categorieCodesFromArgs`
throw un `RangeError` explicite si le flag est présent — mappé en JSON-RPC
`-32602` côté `api/mcp.ts`, message guidant vers le mapping nouveaux flags.
Test `api/tools.test.ts > categorieCodesFromArgs > rejette explicitement le
legacy include_inactifs` verrouille ce contrat.

### Pourquoi pas d'alias silencieux
On est en `0.x` OSS, le serveur MCP est utilisé par une poignée de
testeurs early-stage. Garder `include_inactifs` en alias aurait perpétué
l'erreur d'abstraction (« inactif » n'existant pas dans cette extraction)
et empêché les LLMs callers d'apprendre les nouveaux noms de flags.

## [0.5.4] — 2026-05-10

**Hotfix perf #3 — `EXECUTE format` pour contourner le plan generic PostgREST**

V0.5.3 (index couvrant) résolvait le problème en EXPLAIN ANALYZE direct
(39 ms) mais pas via PostgREST (8 937 ms mean → timeout 57014). Diagnostic
via `pg_stat_statements` : PostgREST wrappe la query dans un pattern
`json_to_record LATERAL rpc(...)` qui empêche le planner de voir
`p_departement` au planning time → plan generic biaisé. Détail technique
dans la migration `20260510T030000`.

### Corrigé
- Mig `20260510T030000_rpps_par_specialite_dept_execute_format.sql` : RPC
  réécrite en `LANGUAGE plpgsql STABLE` avec `EXECUTE format($q$ ...
  WHERE r.code_departement = %L::CHAR(3) ... $q$, p_departement)`.
- Le `%L` interpole `p_departement` comme literal SQL → le planner voit
  `r.code_departement = '75'::CHAR(3)` et utilise les MCV de pg_stats
  pour estimer correctement la sélectivité → custom plan optimal à
  chaque appel → Index Scan sur `rpps_dept_insee_sort_idx` (V0.5.3).
- Garde `length(p_departement) NOT IN (2, 3)` (V0.5.1) maintenue en
  defense-in-depth pour les callers PostgREST directs.
- Test live confirmé : dept 75 = 786 ms, dept 13 = 523 ms, dept 08 =
  504 ms (pas de régression sparse), dept 75 + filtre profession =
  579 ms. Tous OK.

Trade-off : `LANGUAGE plpgsql` au lieu de `sql` → fonction non-inlinable
(Function Scan dans le plan parent). C'est OK car le `EXECUTE format`
force un plan custom à chaque appel, ce qui contourne précisément le
problème PostgREST. Coût planning ~0,1 ms par appel, négligeable.

## [0.5.3] — 2026-05-10

**Hotfix perf #2 — index composite couvrant `(code_departement, code_insee, nom, prenom, id)`**

La V0.5.2 (`LANGUAGE sql STABLE` inlinable) n'a pas suffi : smoke test live a
confirmé l'inlining (pas de `Function Scan` dans le plan) mais le planner
choisit toujours `rpps_insee_idx` (Presorted Key sur code_insee) → Index
Scan stream qui filtre 100K+ rows avant d'atteindre LIMIT 50 → timeout 57014
sur dept 75/13. Cas classique de "wrong index ORDER BY + LIMIT" documenté
par pganalyze (Tom Lane confirme que les stats Postgres ne suffisent pas
encore pour détecter ce pattern, état mai 2026).

### Corrigé
- Mig `20260510T020000_rpps_dept_insee_covering_idx.sql` :
  - Nouvel index `rpps_dept_insee_sort_idx (code_departement, code_insee,
    nom, prenom, id)` sur la table prod (effet immédiat). `CREATE INDEX`
    bloquant — pas `CONCURRENTLY` (Supabase migrations en transaction
    interdit CONCURRENTLY, cf migrations 000015/000019 précédentes).
  - Redéfinition de `ingest_create_rpps_staging` pour mirroir l'index
    sur la table staging. Sans cette mise à jour, le prochain cron RPPS
    (5 du mois) aurait recréé `rpps_staging` SANS l'index, swap atomic
    → l'index aurait été renommé en `rpps_previous_dept_insee_sort_idx`
    (perdu côté prod) → retour au timeout.
  - `COMMENT ON INDEX` documentant la finalité pour traçabilité future.
- Diagnostic comparatif via EXPLAIN ANALYZE en transaction (ROLLBACK final) :
  - Index complet → **13 ms** (Index Scan + early termination LIMIT 50)
  - Index minimal `(dept, insee)` → 3360 ms (doit lire 76K rows pour
    resorter nom/prenom/id en top-N heapsort)
  - Sans index nouveau → timeout 15s/57014
- Trade-off accepté : ~80 MB stockage sur 2,2 M rows = 1,4 % du quota
  Supabase. Solution plus robuste qu'un trick `ORDER BY + 0` ou
  `WITH MATERIALIZED` (pas de matérialisation explicite à chaque appel).
- Audit cross-tables (FINESS, Ameli) : indexes prod ↔ staging restent en
  sync, aucune dette.

## [0.5.2] — 2026-05-10

**Hotfix perf — `rpps_par_specialite_dept` réécrit en `LANGUAGE sql STABLE`**

Smoke test live post-V0.5.1 a confirmé que dept 75 et 13 timeoutent à 15s
malgré la mitigation `statement_timeout = '15s'`. Root cause : `LANGUAGE
plpgsql STABLE` empêche l'inlining et bascule sur un plan generic après
5 appels (default PG ≥ 12 `plan_cache_mode=auto`), qui choisit l'index
`rpps_insee_idx` (presorted key) et stream-filter ~120K rows au lieu d'un
bitmap scan sur `rpps_dept_categorie_idx`.

### Corrigé
- Mig `20260510T010000_rpps_par_specialite_dept_sql_inline.sql` : RPC
  réécrite en `LANGUAGE sql STABLE` sans clause `SET search_path` (Postgres
  bloque l'inlining quand `proconfig IS NOT NULL`, cf
  `inline_set_returning_function`). PostGIS étant installé dans `public`,
  pas de qualification nécessaire pour `ST_AsGeoJSON`.
- Plan désormais re-calculé à chaque appel avec les vrais params → bitmap
  index scan + top-N heapsort → dept 75/13 < 100 ms (vs timeout 15s).
- `RESET statement_timeout` annule le filet 15s de la V0.5.1 (devenu
  inutile).
- Caller TS `getRppsParSpecialiteDept` (`src/sante/rpps-db.ts`) résout
  désormais le default `categorieCodes` côté client (`CATEGORIE_CODES_ACTIFS
  = ["C","M"]`) — la nouvelle RPC SQL exige une liste non-vide pour rester
  inlinable. Comportement sémantiquement identique pour les callers MCP
  normaux. Effet de bord : un caller PostgREST direct passant `[]` recevra
  0 rows au lieu des actifs implicites (conforme à la sémantique
  `ANY(empty array) = false` de Postgres).

## [0.5.1] — 2026-05-09

**Hotfix RPPS — récupère les ~970 K PS skippés par V0.5.0**

(+77 % de couverture ingérée vs V0.5.0). Le 1er run V0.5.0
(run GH `25607546400`) avait skippé 43 % des PS car le parser exigeait une
adresse de structure matchée sur l'index commune INSEE — exactement la
valeur ajoutée du RPPS vs Ameli (étudiants, retraités, salariés CH/CHU sans
adresse site, libéraux à domicile).

### Corrigé après les 1ers runs V0.5.1
- Retry schema-cache miss étendu à `PGRST204` (column not found) en plus de
  `PGRST205` (table not found). Le 1er run V0.5.1 (run GH 25611048725) a fail
  à 33s sur la colonne `geom_source` fraîchement ajoutée — PostgREST n'avait
  pas encore propagé le `NOTIFY 'reload schema'` au moment du 1er INSERT. Les
  2 codes signalent le même phénomène, le retry exponentiel les couvre tous
  les deux désormais.
- `statement_timeout` étendu à 10 min sur `ingest_atomic_swap` (mig
  `20260509T220000_atomic_swap_extended_timeout.sql`). Le 2e run (GH
  25611148383) a tout réussi côté pipeline (2,23 M rows ingérées, 391 K
  matched FINESS, geo coverage 74,13 %) mais le swap atomic a fail au
  timeout 60s default — DDL (RENAME table + 14 RENAME INDEX en cascade) sur
  2,23 M rows avec geog GIST gigantesque dépasse le timeout. Scope limité
  à la fonction (les autres RPCs gardent 60s).
- `rpps_par_specialite_dept` perf fix (mig
  `20260510T000000_rpps_par_specialite_dept_perf_fix.sql`). 3 facteurs
  cumulés diagnostiqués au smoke test des 17 tools MCP : (1) mismatch type
  CHAR(3) vs param TEXT cassait l'usage de l'index B-tree dept (seq scan
  2,2 M rows) → fix var locale typée `CHAR(3)` ; (2) helper
  `rpps_categorie_match($codes)` empêchait l'évaluation au planning
  (`cardinality($codes) = 0` runtime) → fix 2 branches plpgsql avec filtre
  catégorie inliné comme literal ; (3) plan generic plpgsql STABLE refuse
  d'utiliser l'index optimal même avec les fixes 1 et 2 → mitigation
  pragmatique `statement_timeout = '15s'` scope local. **Cette mitigation
  ne tient pas en charge dept dense — superseded par V0.5.2.**
- Garde anti-truncation côté SQL sur `p_departement` : `::CHAR(3)` truncate
  silencieusement "0758" → "075". `RAISE EXCEPTION` si `length` ∉ {2, 3} pour
  defense en profondeur (le caller TS valide déjà via `assertValidDept` mais
  un caller direct PostgREST passerait outre). **Garde reportée dans la
  V0.5.2 ?** Non : la nouvelle RPC `LANGUAGE sql` n'autorise pas `RAISE
  EXCEPTION`. La validation reste donc côté caller TS uniquement.

### Refactor parser
- Skip uniquement `no_identity` (rpps_id vide ou nom/prénom manquant).
- Tous les autres PS insérés, avec `geom NULL` si pas de match commune et
  `code_departement` dérivé du code postal quand possible (helper
  `deriveDeptFromCp` — métropole 2-chars, DOM 3-chars 971-978, COM 984-988,
  Corse 20xxx → NULL car ambigu 2A/2B sans la commune).
- Volumétrie cible : **~2,0-2,2 M rows ingérées** (vs 1,27 M en V0.5.0).
- Thresholds recalibrés : `MIN_ROWS=2_000_000`, `MAX_ROWS=2_400_000`,
  `STRUCTURAL_FAIL_THRESHOLD=0.01` (couvre uniquement no_identity).

### Enrichissement post-INSERT via JOIN FINESS
- Nouvelle RPC `ingest_apply_rpps_finess_enrichment_batch(p_limit)` —
  LEFT JOIN sur `finess.num_finess` + CASE WHEN qui pose `geom_source =
  'finess_join'` (avec coords FINESS) ou `'finess_unmatched'` (sentinelle qui
  sort la row du predicate du prochain scan). Pattern boucle batched mirror
  de `ingest_apply_finess_geom_batch` (V0.4.2).
- Helper TS partagé `runBatchedRpc(supabase, rpc, params, expected, batch)`
  extrait dans `scripts/ingest/shared.ts` — déduplique le pattern boucle
  utilisé aussi par finess.ts.
- Index partiel `rpps_staging_pending_enrichment_idx WHERE geom IS NULL AND
  num_finess IS NOT NULL AND geom_source IS NULL` pour rester en O(p_limit)
  par batch malgré 970 K rows éligibles.
- 2 sentinelles defense en profondeur :
  1. Throw si `enrichedCount === 0 && initialNoGeo > 0` (régression totale
     du JOIN, indépendant du sample size).
  2. Throw si `initialNoGeo >= 1000 && matchRate < 10 %` (régression
     partielle — bruit du ratio absorbé sous le sample min).
- Filet final `geoRate < 25 %` reste en place (FLOOR catastrophe).

### Filtre catégorie professionnelle
- Nouveau param `p_categorie_codes TEXT[]` sur les 3 RPCs query
  (`rpps_in_radius`, `rpps_par_specialite_dept`, `rpps_dans_etablissement`).
- Helper SQL `rpps_categorie_match(code, codes)` — source unique pour la
  sémantique : `cardinality = 0 → C, M, IS NULL` (default actifs) ;
  `cardinality > 0 → ANY(codes) OR IS NULL`.
- Nouveau param MCP `include_inactifs: boolean` (default `false`). Description
  enrichie : « Par défaut, ne renvoie que les PS en activité (Civil C +
  Militaire M). Passer `include_inactifs: true` pour inclure aussi
  Retraité (R), Étudiant (E), Suspendu (S), Décédé (D). »
- `coerceBoolean(args.include_inactifs)` — accepte aussi `"true"` / `"1"`,
  throw `RangeError` (mappé `-32602`) sur valeur ambiguë.
- Indexes composites `rpps_categorie_idx` + `rpps_dept_categorie_idx`
  (mirror sur staging) pour la perf des filters dept dense.

### Migration SQL `20260509T210000_rpps_v051_relax_constraints`
- `ALTER TABLE rpps ALTER code_departement DROP NOT NULL` (idem staging DDL).
- `ADD COLUMN geom_source TEXT` (rpps + staging).
- DDL staging recréé en superset strict (les colonnes/indexes manquants au
  swap atomic seraient silencieusement perdus).
- Field `categorie` ajouté au shape `RppsResult` (déplacé depuis
  `RppsLookupResult` qui le redéfinissait — anti-duplication).

### Discipline post-fix
- `pnpm test:unit` : **374 tests verts** (16 nouveaux cas RPPS, 10 nouveaux cas
  `deriveDeptFromCp`).
- `pnpm typecheck` clean (tsconfig + tsconfig.api).
- `pnpm lint` clean (Biome).
- `/simplify` (3 agents standalone) + `/review` LOOP 4 rounds (3 agents
  pr-review-toolkit) jusqu'à CONVERGENT.

## [0.5.0] — 2026-05-09

**Phase 2 RPPS / Annuaire Santé ANS** — la pièce qui complète le triangle de
couverture santé. Là où Ameli ne couvre que les libéraux conventionnés (~462 K),
RPPS couvre **tous les PS** : libéraux + salariés (hospitaliers, salariés en
LBM/cabinet) + remplaçants + retraités inscrits. Volume : ~2,23 M lignes.
Apporte aussi un identifiant national stable (`rpps_id` / IDNPS) qui permet
le pivot PS↔FINESS (lien `num_finess` exposé sur chaque row).

### 🆕 4 nouveaux tools MCP

- `professionnels_rpps_in_radius` — recherche dans un rayon, filtres par
  profession (nomenclature ANS), savoir-faire (DES/DESC), mode d'exercice
  (libéral / salarié / mixte / remplaçant / volontariat).
- `professionnels_rpps_par_dept` — listing départemental + pagination via
  `offset`. Préférer Ameli pour les libéraux conventionnés ; cet outil sert
  surtout à compter ou lister les salariés / l'effectif total.
- `rpps_dans_etablissement` — **killer feature** qui répond enfin à
  *"qui travaille dans ce labo / hôpital / clinique ?"*. Filtre indexé sur
  `num_finess`, retourne tous les PS rattachés (libéraux vacataires +
  salariés). Couverture salariés CH/CHU/cliniques excellente.
- `professionnel_by_rpps` — fiche par identifiant national (11 chars). Si non
  trouvé en base locale (snapshot mensuel J-30 max), tente automatiquement
  un **fallback live FHIR ANS** (`gateway.api.esante.gouv.fr/fhir/v2`).
  Le champ `source` distingue `db` / `ans_fhir`.

Total tools MCP exposés : **17** (V0.4.6 = 13 + 4 RPPS).

### Pipeline d'ingestion mensuel

- Source : data.gouv `annuaire-sante-extractions-...-rpps`, fichier
  `ps-libreacces-personne-activite.txt` (~803 Mo, ~2,23 M lignes, Licence
  Ouverte v2.0). MAJ mensuelle côté ANS.
- Cron : `0 4 5 * *` UTC (le 5 du mois — laisse le temps à ANS de publier
  l'extract autour du 1er-3 sans cogner FINESS / Ameli).
- Pipeline ETL réutilise les patterns FINESS/Ameli : SHA256 short-circuit,
  threshold parsedCoordRejected, atomic swap, canary post-swap, threshold
  unmatched-locality (8%) + structural-fail (1%).
- Format : pipe-delimited (`|`), UTF-8. BATCH_SIZE 1000 (vs 500 Ameli) pour
  économiser ~2200 round-trips Supabase sur les 2,23M rows.
- Géocodage : centroïde commune (comme Ameli). Le caller peut enrichir vers
  une coord adresse en croisant le `num_finess` exposé avec
  `etablissement_by_finess`.

### Fallback FHIR ANS live

- Nouveau module `src/sante/ans-fhir.ts`. Pattern miroir de `insee-sirene.ts`
  (V0.4.5) : header `ESANTE-API-KEY`, no-op gracieux sans clé, log différencié
  404 (warn) vs 401/403/5xx (error), timeout 60s avec AbortController.
- Endpoint : `GET /Practitioner?identifier=urn:oid:1.2.250.1.71.4.2.1|<rpps_id>`.
- Nouvelle env var **optionnelle** `ANS_FHIR_API_KEY` (UUID gratuit obtenu via
  inscription Gravitee sur portal.api.esante.gouv.fr).
- API publique en libre accès depuis avril 2025, pas de quota documenté
  pendant la bêta — limites annoncées « après fin 2025 ».

### Migration SQL

- Table `rpps` (BIGSERIAL PK, 28 colonnes incluant `rpps_id` indexé,
  `num_finess` indexé, `mode_exercice_code` indexé, geog GENERATED).
- 4 RPCs : `rpps_in_radius`, `rpps_par_specialite_dept`, `rpps_dans_etablissement`,
  `rpps_lookup_by_id`. SECURITY INVOKER (anon read uniquement).
- 1 RPC SECURITY DEFINER : `ingest_create_rpps_staging` (pattern Ameli/FINESS).

### Discipline post-fix

- 24 nouveaux tests unitaires (12 ans-fhir + 12 parser RPPS).
- **362 tests verts** au total (hors integration qui requièrent Supabase Local).
- tsc clean (tsconfig.json + tsconfig.api.json).
- 1 helper ajouté `getUntypedAnonClient()` (pendant côté read du
  `getUntypedServiceClient` ingest existant) — utilisé temporairement par
  `rpps-db.ts` en attendant la régénération de `Database` types post-merge.

### Volumétrie projetée

- DB Supabase : ~480 MB FINESS+Ameli aujourd'hui → ~930 MB après RPPS
  (~450 MB ajoutés). Marge confortable sur Pro tier 8 GB.
- Coût d'ingestion : ~15-25 min/run mensuel.

## [0.4.6] — 2026-05-09

Patch post-test live V0.4.5 (claude.ai a relancé les 13 tools, 7/10 ✅,
1 ❌ B3, 2 ⚠️ contrat).

### B3 — UPDATE SQL one-shot sur les données prod existantes

Le `collapseWhitespace` ajouté en V0.4.4 vit dans le parser d'ingestion ;
les ~93K rows déjà en table `finess` (ingérées avant V0.4.4) gardaient
leurs doubles espaces. Audit : **2493 rows polluées** sur 93403 (2.7%) —
2201 `raison_sociale` + 301 `voie`. UPDATE appliqué :

```sql
UPDATE finess
SET raison_sociale = regexp_replace(trim(raison_sociale), '\s+', ' ', 'g'),
    ville = regexp_replace(trim(ville), '\s+', ' ', 'g'),
    voie = regexp_replace(trim(voie), '\s+', ' ', 'g')
WHERE raison_sociale ~ '\s{2,}' OR ville ~ '\s{2,}' OR voie ~ '\s{2,}';
```

Vérification post-UPDATE : 0 row polluée, BIO ARD'AISNE 4 sites tous propres
(`"LBM BIO ARD'AISNE"`). Idempotent (regex ne match plus après application),
appliqué en prod via MCP Supabase. Le fix V0.4.4 côté parser garantit que
les futures ingestions n'ont plus le problème.

### `siren_source: "dinum"` par défaut sur retour DINUM

Avant V0.4.6, le champ `siren_source` n'était émis que sur le path fallback
INSEE V3 (`"insee_v3"`). Le caller MCP ne pouvait pas distinguer "DINUM a
répondu" de "champ pas implémenté" → retour ambigu. Maintenant le contrat
est cohérent : **toujours présent**, valeur explicite (`"dinum"` ou
`"insee_v3"`).

## [0.4.5] — 2026-05-09

Correctif d'auth INSEE SIRENE découvert post-merge V0.4.4 : le portail INSEE
moderne (`portail-api.insee.fr`) expose une simple **clé API UUID** par
défaut, PAS un flux OAuth2 client_credentials. La V0.4.4 partait sur OAuth2,
incompatible avec les clés effectivement émises par le portail.

### Auth INSEE SIRENE V3.11 — refactor majeur

- **Une seule variable d'env** `INSEE_SIRENE_API_KEY` (UUID issu du portail
  INSEE, plan « api key »). Remplace les 2 vars OAuth2 V0.4.4
  (`INSEE_SIRENE_CLIENT_ID` + `INSEE_SIRENE_CLIENT_SECRET`).
- **Header HTTP** `X-INSEE-Api-Key-Integration` (custom Gravitee côté INSEE,
  vérifié 2026-05-09 — `Authorization: Bearer`, `apikey:`,
  `X-Gravitee-Api-Key:` retournent tous 401).
- **1 seul appel HTTP par lookup** au lieu de 2 (suppression du round-trip
  `/token` OAuth2). Latence p99 divisée par 2 sur le path nominal.
- **Suppression du cache token** module-level (`tokenCache`,
  `getInseeBearerToken`, `__resetInseeTokenCacheForTesting`,
  `TOKEN_REFRESH_MARGIN_MS`, `FALLBACK_TOKEN_TTL_SEC`) — ~90 LOC retirées.
- **Mapping V3.11 corrigé** : les champs métier (`denominationUniteLegale`,
  `nomUniteLegale`, `activitePrincipaleUniteLegale`,
  `etatAdministratifUniteLegale`, `categorieJuridiqueUniteLegale`) vivent
  dans `uniteLegale.periodesUniteLegale[0]` (la **période courante**, pas
  directement sur `uniteLegale`). V0.4.4 lisait à plat → mapping silencieux
  sur `null`. Vérifié live sur SIREN 787120435 (BIO ARD'AISNE).
- **Sélection de la période courante** par `dateFin === null` plutôt que
  l'index `[0]` aveugle, avec fallback sur `[0]` + `console.warn` si aucune
  période ouverte (cas dégénéré : entreprise cessée, données historiques).
- **Strip guillemets** dans `getInseeApiKey()` : certains parsers `.env`
  conservent les quotes entourantes, ce qui faisait échouer l'auth en 401.
- **Log différencié** : `console.warn` sur 404 (outcome attendu — SIREN
  vraiment absent de SIRENE), `console.error` sur 401/403/5xx/network
  (vrais incidents). Évite de polluer les dashboards Sentry/Vercel.
- **Rate limit INSEE** : 30 req/min documenté dans la JSDoc — `fetchJson`
  retry sur 429 mais sérialise. Le fallback est conçu comme ponctuel (~1%
  des SIREN), pas comme source primaire.

### ⚠️ Breaking — surface lib npm

Exports retirés depuis `src/sante/index.ts` :
- `getInseeSirenCredentials` → remplacé par `getInseeApiKey` (différente
  signature : retour `string | null` au lieu de `{clientId, clientSecret} | null`)
- `getInseeBearerToken` → supprimé (plus de token endpoint)
- `__resetInseeTokenCacheForTesting` → supprimé (plus de cache)
- type `InseeSireneCredentials` → supprimé (remplacé par retour `string`)

La surface MCP (tools côté serveur) est identique à V0.4.4 — seuls les
callers TS qui importaient ces helpers depuis la lib npm sont impactés.

### Tests

338 tests verts (+ 20 nouveaux insee-sirene, dont fake timers sur les 2 tests
retry pour ramener le wall-clock CI de 14.8s à 6.4s ; +6 tests strip
guillemets paramétrés via `it.each` + sélection période courante par
`dateFin === null`).

### Fix cosmétique post-déploiement

`format_count_human(BIGINT)` retournait `"7.K"` au lieu de `"7.0K"` quand
la décimale arrondie était 0 (`to_char(..., 'FM999D9')` strippe les zéros
trailing avec `FM`). Remplacé par `round(..., 1)::TEXT`, déterministe et
locale-indépendant. Validé live sur prod après application de la migration.

## [0.4.4] — 2026-05-09

Audit Claude.ai sur les 13 tools MCP : 4 bugs identifiés (B3/B5/B6/B7) +
2 garde-fous d'observabilité ingestion + 1 fallback API live (SIRENE INSEE V3).

### Tools MCP

- **`entreprises_in_radius`** : `perPage` propagé dans le fallback
  `naf + lat/lon/radius` (validation stricte 1–25, RangeError sinon). Sans
  cela, `perPage: 3` retournait jusqu'à 25 résultats post-filtre Haversine.
- **`lister_specialites_ameli`** : 2 nouvelles colonnes `libelle_clarifie`
  (désambiguïsation des libellés partagés calculée en SQL via sous-requête
  scalaire `COUNT(DISTINCT code)`) et `is_libelle_partage`. Format compact
  via le helper SQL `format_count_human` (sortie stable indépendante du
  `lc_numeric` de session). Robuste à un nouveau code dupliqué Ameli.

### Données ingérées

- **FINESS `raison_sociale` / `ville` / `voie`** : `collapseWhitespace`
  appliqué à l'ingestion (DREES émet parfois des doubles espaces qui
  produisent des doublons logiques côté equality matching).

### Type lib npm

- `Finance.caFiable: boolean` exposé sur les retours DINUM. `false` quand
  `ca === 0 && resultatNet > 0` (pattern observé à 100% sur les SELARL
  pharma 47.73Z qui ne déclarent pas leur CA au RNE). Vraie dormance reste
  `caFiable: true`.
- Nouveau type `EntrepriseSirenSource = "dinum" | "insee_v3"` (champ
  `Entreprise.siren_source`).

### Fallback API live — SIRENE INSEE V3.11

Nouveau module `src/sante/insee-sirene.ts` : quand DINUM
`recherche-entreprises.api.gouv.fr` ne connaît pas un SIREN (statut
diffusion partielle), `getEntrepriseBySiren` tente automatiquement un
lookup via SIRENE INSEE V3.11. No-op gracieux si la clé n'est pas
configurée. **⚠️ Le mode d'auth a été réécrit en V0.4.5** (OAuth2 retiré,
remplacé par simple API key UUID + header `X-INSEE-Api-Key-Integration`).
Voir l'entrée [0.4.5] ci-dessus.

### Observabilité ingestion

- **Checksum SHA-256 du CSV téléchargé** : tracé dans `ingest_log.csv_sha256`
  + short-circuit `same_checksum` quand le fichier est byte-identique au
  dernier success → skip COPY/VALIDATE/SWAP (économise plusieurs minutes
  Postgres + IOPS).
- **Canary post-swap** : nouvelle table `ingest_canary_targets` (5 cibles
  FINESS hardcodées : 3 LBM BIO ARD'AISNE Charleville + AP-HP Pitié-Salpêtrière
  + AP-HM Timone). RPC `check_ingest_canary(p_source)` appelé après
  l'atomic swap, missing keys écrits dans `ingest_log.canary_failures`
  sans rollback. Ameli reste sans cibles seedées (canary inactif jusqu'à
  identification de cibles stables).

### Robustesse

- `format_count_human(BIGINT)` defensive sur `n < 0`.
- INSEE timeout 60s (couvre les retries fetchJson cumulés).
- Validation stricte `perPage` (RangeError plutôt que clamp silencieux).

### Migrations SQL

- `20260509T140000_ingest_log_checksum_and_canary.sql`
- `20260509T140200_rpc_ameli_lister_specialites_clarifie.sql`

### .env.example

Ajout des 2 variables OAuth2 `INSEE_SIRENE_CLIENT_ID` /
`INSEE_SIRENE_CLIENT_SECRET` — **remplacées en V0.4.5** par une seule
`INSEE_SIRENE_API_KEY` (cf. entrée [0.4.5]).

### Tests

- 334 tests unitaires verts (+ ~22 nouveaux : 17 fallback INSEE, 3 SHA256
  + canary, 2 perPage).
- Aucun changement de comportement hors scope des chantiers.

## [0.4.3] — 2026-05-09

### ⚠️ Breaking — surface lib npm

Les trois lookups par identifiant retournent désormais un objet typé
`LookupResult<T>` discriminé par `found` au lieu d'un `T | null` brut.
Migration côté caller TS :

```ts
// Avant 0.4.3
const e = await getEntrepriseBySiren("787120435");
if (e) {
  console.log(e.siren);
}

// 0.4.3+
const e = await getEntrepriseBySiren("787120435");
if (e.found) {
  console.log(e.siren);
} else {
  console.warn(`SIREN introuvable : ${e.message} (status=${e.lookupStatus})`);
}
```

Fonctions concernées :
- `getEntrepriseBySiren(siren)` → `LookupResult<Entreprise>`
- `getCommuneByCode(code)` → `LookupResult<Commune>`
- `getFinessByNumFiness(num)` → `LookupResult<FinessResult>`

Côté serveur MCP runtime (caller LLM) : aucune cassure, le JSON expose
simplement le champ `found` en plus.

### Added

- **2 nouveaux tools MCP** :
  - `lister_specialites_ameli` : liste des codes spécialité Ameli (88+ entrées
    triées par fréquence) avec leur `type_ps_code` de rattachement.
  - `lister_types_ps_ameli` : liste des codes `type_ps` (3 entrées en base)
    avec un libellé clarifié et `specialites_presentes` (jsonb_agg des
    spécialités regroupées sous chaque type_ps). Résout l'ambiguïté du
    libellé natif Ameli pour le code `2`.
- **Type `LookupResult<T>`** partagé (`src/core/lookup-result.ts`) avec
  helpers `lookupFound` / `lookupNotFound` et statuts
  `found | not_found | ambiguous`.
- **Pattern `query_metadata`** sur les listings FINESS et Ameli
  (`geo_precision`, `distance_type: "haversine_postgis"`, notes actionnables
  sur fraîcheur DREES et précision centroïde commune).
- **Helper `expectRpcRows`** dans `db-helpers.ts` : throw explicite quand
  un RPC viole son contrat (`data === null` sans erreur amont).
- **Compteur `parsedCoordRejected`** côté ingestion FINESS, avec ladder
  warn 2 % / throw 5 % pour bloquer les ingestions partiellement géocodées
  causées par un column shift Lambert93 amont.
- **Helper `runIfMain()`** factorisé dans `scripts/ingest/shared.ts`,
  remplaçant la duplication entre `ameli.ts` et `finess.ts`.

### Changed

- **Doc tools Ameli corrigée** : la description listait des codes type_ps
  faux (`'3' sage-femme`, `'4' chir-dentiste`, `'8' kiné`) — codes
  inexistants dans la nomenclature Ameli. Audit Charleville 2026-05-09
  validé sur le CSV source (549 K lignes).
- **`load-env.ts`** : passage en path absolu via `fileURLToPath(new URL(...))`
  pour `.env.local` — corrige le no-op silencieux quand le script tournait
  depuis un autre cwd.
- **`metersToKm`** factorisé dans `core/numbers.ts` (auparavant dupliqué
  entre `ameli-db.ts` et `finess-db.ts`).
- **`assertValidDept`** ajouté dans `territoire/dept-codes.ts`,
  `validateDepartement` côté Ameli devient un wrapper trivial. Single
  source of truth INSEE.
- **`validateTypePsCodes`** au DB layer Ameli : un caller passant
  `type_ps_codes=["3"]` (laboratoires, filtré à l'ingestion) recevait
  silencieusement un résultat vide. Throw explicite avec orientation vers
  FINESS.
- **README** enrichi : section fraîcheur DREES (latence 1-2 mois pour
  structures émergentes), distance haversine vs routière, nomenclature
  type_ps clarifiée, lookups silencieux corrigés.

### Fixed

- Silent failure `entreprise_by_siren` qui retournait `null` brut sans
  message ni statut (cas SIREN introuvable + cas régression API DINUM
  full-text non distingués).
- Silent fallback `data ?? []` sur les RPCs Supabase : un `data === null`
  sans error retournait silencieusement un résultat vide. Désormais throw
  explicite (cf. `expectRpcRows`).

### Migration

- Migration SQL `20260509000002_rpc_ameli_nomenclature.sql` : 2 nouveaux
  RPCs `ameli_lister_specialites` et `ameli_lister_types_ps`. Aucun
  impact sur les RPCs existants.

## [0.4.2] — 2026-05-09 (pré-release)

- Migration Pro tier Supabase (8 GB) après incident free-tier disk
  saturation lors de l'ingestion Ameli.
- Colonnes typées `coordx_lambert93` / `coordy_lambert93` (DOUBLE PRECISION)
  remplacent la lecture via `raw->>'coordxet'` JSONB.
- `load-env.ts` : helper de chargement `.env.local` avec fallback `.env`.

## [0.4.0] — 2026-05-08

- Ingestion Annuaire Santé Ameli (libéraux conventionnés).
- 2 nouveaux tools MCP : `professionnels_in_radius`,
  `professionnels_par_specialite_dept`.
- Géocodage par centroïde commune (geo.api.gouv.fr).

## [0.3.0] — 2026-05-08

- Ingestion FINESS DREES dans Supabase + PostGIS.
- 3 tools MCP : `etablissements_finess_in_radius`,
  `etablissements_finess_by_categorie`, `etablissement_by_finess`.
- 24 familles FINESS catégorisées (~92 % du volume).

## [0.2.0] — version initiale

- Toolkit TS pour données publiques françaises.
- Tools territoire (geo.api.gouv) + DINUM Recherche Entreprises.

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Statut

Flux live des **créations de tokens pump.fun**, lues directement on-chain sur Solana et poussées vers un front web temps réel. Stack **TypeScript / Node.js**.

## Stack

- Runtime : Node.js (ESM, `"type": "module"`)
- Langage : TypeScript (sorties compilées dans `dist/`)
- Serveur : Express (statique `public/`) + `ws` (WebSocket serveur `/ws` et clients sortants)
- Front : HTML/CSS/JS statique, sans build (`public/`)

## Commandes

- Install : `npm install`
- Dev (watch) : `npm run dev` — lance `src/server.ts` via `tsx watch`
- Build : `npm run build` — `tsc` vers `dist/`
- Start (prod) : `npm start` — `node dist/server.js`
- Typecheck : `npm run typecheck` — `tsc --noEmit` (sert de vérif principale, pas de lint ni de tests pour l'instant)

### Variables d'environnement

- `PORT` — port HTTP (défaut `3000`).
- `SOLANA_RPC_WS` — endpoint RPC Solana WebSocket (défaut `wss://api.mainnet-beta.solana.com`). Interchangeable avec n'importe quel RPC (un free-tier type Helius est plus robuste si le RPC public rate-limite).

## Architecture

Flux de données : **RPC Solana → source → serveur → navigateur**.

- `src/types.ts` — `PumpFunEvent` (le modèle d'événement unifié) et `PumpFunEventKind` (`new_token` | `trade` | `migration`).
- `src/sources/source.ts` — interface `PumpFunSource` (`start(onEvent)` / `stop()`).
- `src/sources/onchain.ts` — **source active** `OnchainSource`. S'abonne via `logsSubscribe` (filtre `mentions` = programme pump.fun `6EF8…F6P`) sur le RPC Solana, déduplique par signature, et décode trois events Anchor depuis les lignes `Program data:` (repérés par discriminant) : `CreateEvent` → `new_token`, `TradeEvent` (`vdt/007mYe4=`) → `trade` (buy/sell, SOL en lamports/1e9, tokens en raw/1e6), `CompleteEvent` (`X3JhnNQumAg=`) → `migration` (bond). Émet ~35 trades/s. Reconnexion avec backoff, heartbeat de diagnostic.
- `src/sources/pumpportal.ts` — ancienne source `PumpPortalSource` (WebSocket PumpPortal). **Non utilisée** : conservée pour référence. Captait ~5× moins de créations que la lecture on-chain et dépendait d'un tiers.
- `src/server.ts` — instancie la source. Les `new_token` alimentent le **flux principal** (buffer de 200, rejoué aux nouveaux clients, diffusé à tous via `/ws`). Les `trade`/`migration` ne sont PAS diffusés en masse : ils remplissent un **historique par mint** borné (`histories`, ~400 derniers tokens × 300 events). Protocole WS : `{t:"watch",mint}` → `{type:"history"}` puis `{type:"detail"}` en direct pour ce mint ; `{t:"unwatch"}` arrête. **Market cap temps réel** : MC en SOL (on-chain, depuis les réserves) suivi par mint et diffusé en ticks throttlés (`{type:"mc",solUsd,prices}`, 1,5 s) avec le prix SOL/USD (CoinGecko, poll 30 s). **Scanner de wallet** : `{t:"watchWallet",wallet}` → chaque trade de ce wallet poussé en `{type:"walletTrade"}` (source : PumpPortal `subscribeAccountTrade`, payante) ; `{t:"unwatchWallet"}` arrête. **Suivi du token** (`tokenScans` + `tokenScanRefs`) : quand le wallet ACHÈTE un token, le serveur fait `walletFeed.watchToken(mint)` → **PumpPortal `subscribeTokenTrade`** (MC fiable), pas l'on-chain : le décodage AMM on-chain donnait des MC peu fiables (mauvaise attribution sur tx multi-hop). Chaque trade du token (de n'importe qui) est routé en `{type:"tokenTrade"}` vers le client ; arrêt (`unwatchToken`) quand le wallet VEND (refcount multi-clients). **Décision** : page principale/live feed = 100 % on-chain ; page wallet (trades wallet + trades tokens + simulations) = PumpPortal (clé payante). `OnchainSource.watchToken`/`decodePumpSwapTrade` restent dans le code (plus utilisés par le wallet) au cas où. Le routage (wallet vs token) se fait dans le handler `walletFeed.handlers` par `traderPublicKey`/`mint`. Le **MC est affiché à chaque trade** sur la page wallet (colonne MC, en USD via le prix SOL des ticks `mc` — bonding curve depuis les réserves virtuelles, AMM depuis les réserves du pool ; les trades du wallet eux-mêmes portent le `marketCapSol` de PumpPortal). Sert aussi `public/` en statique.
- `public/` — **page principale** : `index.html` + `app.js` (flux créations ; colonne **MC $** live ; clic token → panneau `#detail` timeline + stats ; filtres All/Mayhem/Classic ; bouton on/off `#scan-toggle` qui gèle l'arrivée de nouveaux tokens côté client). **page scanner** : `wallet.html` + `wallet.js` (adresse par défaut pré-remplie, scan auto ; affiche les achats/ventes du wallet + stats + MC par trade ; section « tokens détenus » = trades on-chain des tokens achetés ; section **« Simulation d'achat »** = paper-trading **client-only** : stratégie provisoire `DROP_TRIGGER`=−5 % — à l'achat du wallet on attend que le MC baisse de 5 %, on simule un achat (fill exactement à −5 %), on clôture quand le wallet vend ; P&L par position affiché. **Tous les MC viennent de PumpPortal** — la réf = le MC du **buy du wallet** (`walletTrade.marketCapSol`), l'entrée = réf×0,95, l'actuel = trades du token (`tokenTrade` PumpPortal). MC affiché en **USD** = `marketCapSol × prix SOL` (formule pump.fun confirmée : MC = prix×1Md supply en SOL, puis × prix SOL ; les USD suivent le prix SOL). Prix SOL = ticks `mc` du serveur (CoinGecko). Tout écart résiduel vs pump.fun = uniquement la source de prix SOL (CoinGecko/Binance ≈ concordants). **40 stratégies en parallèle** (`STRATEGIES` dans `wallet.js`) : chaque token acheté est joué par 40 stratégies (entrées now/dip/breakout ; sorties TP, stop-loss, trailing, breakeven, temps, + **sorties partielles en escalier `legs`** [ladders/moonbags] et **trailing armé `trailArm`**, inspirées de bots pump.fun publics), qui **exitent sur leurs propres règles — PAS à la revente du wallet**. P&L d'une stratégie à legs = somme pondérée des fractions vendues + le reste clôturé (trailing/temps/fin). Côté serveur, après un achat le token est suivi pendant `TRACK_WINDOW_MS` (10 min) puis `{type:"tokenTrackEnd"}` force la clôture au marché. Tableau **une ligne par stratégie** (`#sim-rows` : Trades/Réussite/P&L total/moyen/meilleur/pire), cliquable → détail par token. Persisté **côté serveur en SQLite** (plus de localStorage) : le client reçoit `{type:"simHistory"}` et enregistre via `{t:"simRecord"}` / `{t:"simReset"}`. `style.css` partagé.

Décision non évidente : on lit toute l'activité **directement on-chain** (pas via un fournisseur de données tiers). Seuls tiers = un endpoint RPC (gratuit, swappable via `SOLANA_RPC_WS`) et **CoinGecko** pour le seul prix SOL/USD (gratuit, sans clé ; choisi plutôt que l'oracle Pyth on-chain pour la simplicité — le MC en SOL, lui, reste 100 % on-chain). Le décodage repose sur les discriminants Anchor et l'ordre borsh des champs ; si le programme pump.fun change un event, adapter les `decode*Event` dans `onchain.ts`. Les trades ne transitent jamais en masse vers le navigateur (débit trop élevé) : seul le token ouvert dans le panneau reçoit ses events en direct via le protocole `watch`/`detail`.

Détection « Mayhem » : le flag est décodé **directement on-chain** depuis la CreateEvent (octet booléen après les réserves + un pubkey, offset `aprèsCreator + 72`). Localisé empiriquement en corrélant avec l'`is_mayhem_mode` de PumpPortal (32/32 concordants). Si le layout de l'event change, réajuster l'offset dans `decodeCreateEvent`.

Détection « rug risk » (`server.ts`) : **un seul signal** — un bundle/snipe lourd. On somme les tokens achetés dans la **1ʳᵉ seconde** après création (fenêtre `SNIPE_WINDOW_MS`, via `createdAt`/`firstSecBuy`), toujours affiché en M dans la colonne « 1s Buy ». Si ce total dépasse `SNIPE_RISK_TOKENS` (100M), le mint est flaggé `risk: ["bundle"]` (poussé dans les ticks `mc`). Front : disclaimer « ⚠️ Rug? » + ligne surlignée + filtre `risky` uniquement pour ces tokens. (Les anciens signaux `dev_sold`/`dump` ont été retirés.)

## Persistance (DB)

- `src/db.ts` — **SQLite via `node:sqlite`** (intégré à Node, pas de module natif). Fichier `data.db` (ou `DB_PATH`), gitignoré. **Requiert le flag `--experimental-sqlite`** (déjà dans les scripts `dev`/`start`).
- Tables : `creations` (feed), `trades` (tous les trades PumpPortal wallet+tokens), `sim_trades` (résultats de copy-trading).
- Au démarrage, `server.ts` recharge les 200 dernières créations (`loadCreations`) → le feed n'est pas vide après un reboot. Les créations/trades sont écrits au fil de l'eau.
- Simulations : le moteur reste **côté navigateur**, mais l'historique est **persisté serveur** — le client reçoit `{type:"simHistory"}` à la connexion, enregistre via `{t:"simRecord"}`, et réinitialise via `{t:"simReset"}` (plus de localStorage).
- Les statements sont **préparés à chaque appel** (les StatementSync de node:sqlite peuvent être finalisés par le GC si gardés au niveau module).
- **VPS / PM2** : lancer avec le flag → `pm2 start dist/server.js --name pumpfun --node-args="--experimental-sqlite"` (ou `pm2 start npm --name pumpfun -- start`).

## Notes

- Mettre à jour ce fichier quand : la structure des dossiers change, une source de données est ajoutée/retirée, ou une décision d'architecture non évidente est prise.


## Delegations

**Objectif : économiser au maximum les tokens Claude sans perdre en qualité.** Le travail lourd est
délégué à **Codex** (CLI `codex`, mode non interactif `codex exec`), sans demander de confirmation.
Claude orchestre, fournit le contexte à Codex, puis **vérifie** le résultat.

> Principe clé : les tokens Claude = tout ce qui entre dans son contexte (conversation + sorties
> d'outils + fichiers lus). Déléguer n'économise que si **ce qui revient à Claude reste compact**.
> Lire tout le diff/les logs de Codex annule le gain. Pour les petites tâches, déléguer coûte PLUS
> cher que de les faire soi-même → petit = Claude, gros = Codex.

**Qu'est-ce qui part chez Codex (« lourd ») :**
- Nouvelle feature complète, ou changement touchant plusieurs fichiers.
- Refactor important, migration, génération de boilerplate conséquent.
- Exploration/compréhension d'une grosse base de code (évite à Claude de lire beaucoup de fichiers).

**Ce que Claude garde pour lui-même :**
- Petites corrections, one-liners, ajustements de config, questions/explications.
- L'orchestration : découper la tâche, rédiger un prompt précis pour Codex, lancer `codex exec`.

**Comment lancer Codex pour préserver les tokens Claude :**
- Codex **écrit directement sur disque** ; ne pas lui faire renvoyer le contenu des fichiers dans le chat.
- Rediriger les logs verbeux vers un fichier, ne lire que la fin :
  `codex exec "<tâche>" > /tmp/codex.log 2>&1; tail -n 30 /tmp/codex.log`
- Demander à Codex de terminer par un **résumé court** (fichiers touchés + ce qui a changé).

**Vérification par Claude après Codex (obligatoire, mais « pas chère ») :**
- S'appuyer d'abord sur les **signaux automatiques** : `tsc --noEmit`, lint, tests → ne lire que
  succès/échec + lignes d'erreur. Des tests verts = forte garantie pour quasi zéro token.
- **Spot-check ciblé** : lire seulement le diff des fichiers critiques (`git diff <fichier>`),
  jamais une relecture intégrale de tout.
- Ne pas valider à l'aveugle ; signaler clairement ce qui vient de Codex vs de Claude.

**Prérequis / limites connues :**
- Codex doit être authentifié/configuré ; en cas d'échec, Claude reprend la tâche lui-même.
- Selon le mode de permission, lancer `codex` peut déclencher une demande ponctuelle
  (ajouter `Bash(codex:*)` aux permissions pour un vrai « sans demander »).
- Ceci est une consigne (pas un hook) : suivie au mieux, non garantie de façon déterministe.
- Compromis assumé : vérifier en profondeur coûte des tokens → on privilégie les checks
  automatiques + spot-check plutôt que la relecture ligne par ligne.
// Routes HTTP des parties (préfixe /games) : création, déroulement, historique et consultation
import express from 'express';
import * as repository from '../repository/repository.js';
import { checkAuth } from '../middlewares/checkAuth.js';
import { optionalAuth } from '../middlewares/optionalAuth.js';
import { toState, getColor } from '../utils/gameState.js';
import { Chess } from 'chess.js'
import { getIO, watchGame, scheduleClock, stopClock, endByTimeout } from '../realtime.js';
import { getClock, remainingFor } from '../utils/clock.js';
import { clearGame } from '../presence.js';

// router regroupe toutes les routes de ce fichier
const router = express.Router();

// ---------- Création et salon d'attente ----------
// POST pour créer une nouvelle partie
// checkAuth : il faut être connecté
router.post("/newGame", checkAuth, async (req, res) => {
  try {
    // l'id vient du token, pas du client
    const creatorId = req.user.id;
    // code au hasard à 6 chiffres, à partager avec l'adversaire
    const code = String(Math.floor(100000 + Math.random() * 900000));
    // enregistre la partie, puis la relit pour la renvoyer au client
    await repository.createGame(code, creatorId);
    const game = await repository.findGameByCode(code);
    if (!game) {
      return res.status(404).json({ error: 'Partie non trouvée' });
    }
    // 201 : la partie a été créée
    return res.status(201).json({ game });
  }
  // erreur imprévue, par exemple un problème de base de données
  catch (error) {
    console.error("Erreur dans POST /games/newGame", error);
    return res.status(500).json({ error: "Erreur serveur" });
  }
})

// POST pour join une partie
router.post("/join/:code", checkAuth, async (req, res) => {
  try {
    // bcp d'erreurs 409 CONFLICT => pas necessairement une mauvaise requête
    // mais entre en conflit avec les règles mértier

    // le code vient de l'URL, le joueur vient du token
    const code = req.params.code
    const playerId = req.user.id;
    // vérifie que la partie existe et qu'une place est libre
    const result = await repository.joinGame(code, playerId);
    // refus : on renvoie le statut et le message choisis par le repository
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }

    // le joueur est ajouté à la partie
    return res.status(200).json(result);
  }
  catch (error) {
    console.error("Erreur dans POST /games/join", error);
    return res.status(500).json({ error: "Erreur serveur" });
  }
})

// POST /games/:code/start : le créateur démarre la partie
router.post('/:code/start', checkAuth, async (req, res) => {
  try {
    // passe la partie de 'lobby' à 'en cours' si toutes les conditions sont réunies
    const game = await repository.startGame(req.params.code, req.user.id);
    // rien n'a été modifié : pas le créateur, pas d'adversaire ou partie déjà démarrée
    if (!game) {
      return res.status(409).json({
        error: 'Seul le créateur peut démarrer une partie complète'
      });
    }
    // lance les 60 s : un joueur qui n'ouvre pas la partie est considéré comme déconnecté
    watchGame(game);
    // la pendule des blancs commence à tourner
    scheduleClock(game);
    // renvoie la partie démarrée
    return res.json({ game });
  } catch (error) {
    console.error('Erreur dans POST /games/:code/start', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Abandon ----------
// POST /games/:code/forfeit : un joueur abandonne avec le bouton
router.post('/:code/forfeit', checkAuth, async (req, res) => {
  try {
    // termine la partie, l'ajoute à l'historique et met à jour les cotes Elo
    const result = await repository.forfeitGame(req.params.code, req.user.id);
    // par exemple : partie introuvable ou déjà terminée
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    // on relit la partie pour avoir son état final
    const game = await repository.getDetailsGameByCode(req.params.code)
    // même état pour tout le monde, donc sans couleur
    const sharedState = toState(game, null)
    delete sharedState.color
    // prévient en direct les joueurs et les spectateurs
    getIO().to(`game:${game.id}`).emit("game:state", sharedState)
    // partie finie : on arrête les comptes à rebours et la pendule
    clearGame(game.id)
    stopClock(game.id)

    // réponse au joueur qui a abandonné
    return res.json(result);
  } catch (error) {
    console.error('Erreur dans POST /games/:code/forfeit', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Historique ----------
// GET /games/history : toutes les parties terminées du joueur connecté
router.get('/history', checkAuth, async (req, res) => {
  try {
    // seulement les parties où le joueur a participé
    const games = await repository.findHistoryGames(req.user.id);
    return res.json({ games });
  } catch (error) {
    return res.status(500).json({ error: 'Erreur lors de la récupération des parties' });
  }
});

// GET /games/history/:id : une seule entrée de l'historique (route sans connexion)
router.get('/history/:id', async (req, res) => {
  // id de l'entrée dans history_games
  const gameId = req.params.id;

  try {
    // $1 est remplacé de façon sécuritaire par gameId (évite les injections SQL)
    const game = await repository.pool.query('SELECT * FROM history_games WHERE id = $1', [gameId]);

    // aucune ligne trouvée avec cet id
    if (game.rows.length === 0) {
      return res.status(404).json({ error: 'Partie non trouvée' });
    }
    return res.json({ game: game.rows[0] });
  }
  catch (error) {
    console.error("Erreur dans GET /games/history/:id", error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Consultation des parties ----------
// GET /games/allGames : parties en direct affichées sur l'accueil, même sans connexion
// doit être AVANT '/:code', sinon Express prend "allGames" pour un code de partie
router.get('/allGames', async (req, res) => {
  try {
    // exclut les parties en attente ('lobby') et terminées
    const games = await repository.getAllGames()
    res.json({ games })
  } catch (error) {
    console.error('Erreur dans GET /games/allGames', error)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

// GET /games/:code : informations du salon d'attente
router.get('/:code', checkAuth, async (req, res) => {
  try {
    // état de la partie et noms des deux joueurs
    const game = await repository.getLobbyInfo(req.params.code);
    // aucun salon avec ce code
    if (!game) {
      return res.status(404).json({ error: 'Partie introuvable' });
    }
    return res.json({ game });
  } catch (error) {
    console.error('Erreur dans GET /games/:code', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Résultat ----------
// POST /games/result : enregistre un résultat envoyé par le client
router.post('/result', checkAuth, async (req, res) => {
  // si player1Id est absent, on prend le joueur connecté
  const { result, endedBy, winnerId = null, player1Id = req.user.id, player2Id = null } = req.body;
  // seules ces valeurs sont acceptées
  const allowedResults = ['Victoire', 'Défaite', 'Nulle', 'Abandon'];
  const allowedEndReasons = ['checkmate', 'forfeit', 'draw', 'stalemate'];

  // 400 : la demande contient une valeur invalide
  if (!allowedResults.includes(result) || !allowedEndReasons.includes(endedBy)) {
    return res.status(400).json({ error: 'Résultat de partie invalide' });
  }

  try {
    // ajoute à l'historique; avec deux joueurs, les cotes Elo changent aussi
    const game = await repository.createGameResult(result, endedBy, winnerId, player1Id, player2Id);

    // renvoie le résultat avec un message à afficher
    return res.status(201).json({
      game: {
        ...game,
        message: endedBy === 'forfeit'
          ? 'Vous avez abandonné la partie.'
          : `La partie est terminée: ${result}.`,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: 'Erreur lors de l’enregistrement de la partie' });
  }
});

// ---------- Déroulement de la partie ----------
// GET /games/details/:code : état du plateau au chargement de la page
// optionalAuth : un visiteur non connecté peut aussi regarder
router.get('/details/:code', optionalAuth, async (req, res) => {
  const { code } = req.params
  // since : version que le client possède déjà (facultatif)
  const { since } = req.query
  try {
    // partie, plateau, joueurs et dernier résultat
    const game = await repository.getDetailsGameByCode(code)
    if (!game) return res.status(404).json({ error: 'Partie introuvable' })

    // sans utilisateur connecté, la couleur est null (spectateur)
    const state = toState(game, req.user?.id ?? null)
    // même version : inutile de renvoyer tout l'état
    if (since !== undefined && Number(since) === state.version) {
      return res.json({ changed: false })
    }
    // sinon, on envoie l'état complet
    res.json({ changed: true, ...state })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

// POST /games/:code/move : valide le coup avec chess.js puis le stocke
// Fait aussi le endgame 
router.post('/:code/move', checkAuth, async (req, res) => {
  // partie visée, coup demandé (case de départ et d'arrivée) et joueur
  const { code } = req.params
  const { from, to, promotion } = req.body
  const userId = req.user.id
  try {
    // 1. vérifications avant d'accepter le coup
    const game = await repository.getDetailsGameByCode(code)
    if (!game) return res.status(404).json({ error: 'Partie introuvable' })

    // 'w' = blancs, 'b' = noirs, null = ne joue pas dans cette partie
    const color = getColor(game, userId)
    if (!color) return res.status(403).json({ error: "Tu ne joues pas dans cette partie" })
    if (game.state !== 'en cours') return res.status(409).json({ error: 'Partie non active' })

    // 2. recrée la partie à partir des coups déjà joués (PGN)
    const chess = new Chess()
    if (game.pgn) chess.loadPgn(game.pgn)
    if (chess.turn() !== color) return res.status(409).json({ error: "Ce n'est pas ton tour" })

    // pendule : le serveur mesure le temps, l'heure du navigateur n'est jamais utilisée
    const now = Date.now()
    const clock = getClock(game, now)
    const remaining = remainingFor(clock, color)
    if (remaining <= 0) {
      // temps écoulé : le coup est refusé et le joueur perd au temps
      await endByTimeout(game.id, code)
      return res.status(409).json({ error: 'Temps écoulé' })
    }

    // 3. joue le coup (un pion promu devient une dame par défaut)
    // chess.js lance une erreur si le coup est illégal
    try {
      chess.move({ from, to, promotion: promotion || 'q' })
    } catch {
      return res.status(400).json({ error: 'Coup illégal' })
    }

    // 4. vérifie si ce coup termine la partie
    // fin de partie : mat ou nulle
    let result = null
    if (chess.isGameOver()) {
      result = chess.isCheckmate() ? (color === 'w' ? 'white' : 'black') : 'draw'
    }

    // 5. sauvegarde le nouveau plateau et la pendule
    // le temps du joueur est figé; celui de l'adversaire tourne à partir de maintenant (sauf fin de partie)
    const newClock = {
      whiteMs: color === 'w' ? remaining : clock.white,
      blackMs: color === 'b' ? remaining : clock.black,
      turnStartedAt: result ? null : now,
    }
    // refusé si la partie a changé depuis notre lecture (autre coup, fin au temps ou abandon)
    const saved = await repository.saveMove(game.id, chess.pgn(), chess.fen(), result, newClock, game.move_count)
    if (!saved) return res.status(409).json({ error: 'La partie a changé, coup refusé' })

    // 6. fin de partie : gagnant et raison
    // si la partie est finie, on l'enregistre dans history_games
    let winnerId = null
    let endedBy = null
    if (result) {
      // la partie n'accepte plus de coups
      await repository.setGameState(game.id, 'finished')

      // en cas de nulle, il n'y a pas de gagnant; sinon c'est le joueur du coup
      const isDraw = result === 'draw'
      winnerId = isDraw ? null : userId
      endedBy = isDraw ? (chess.isStalemate() ? 'stalemate' : 'draw') : 'checkmate'

      // ajoute à l'historique et met à jour les cotes Elo
      await repository.createGameResult(
        isDraw ? 'Nulle' : 'Victoire',
        endedBy,
        winnerId,
        game.creator_id,
        game.joiner_id,
        game.id
      )
    }

    // 7. prépare le nouvel état sans relire la base de données
    const updated = {
      ...game,
      pgn: chess.pgn(),
      fen: chess.fen(),
      result,
      move_count: game.move_count + 1,
      white_ms: newClock.whiteMs,
      black_ms: newClock.blackMs,
      turn_started_at: newClock.turnStartedAt,
      state: result ? 'finished' : game.state,
      last_winner_id: winnerId,
      last_ended_by: endedBy,
    }
    // changements pour socket.io
    // état vu par le joueur qui vient de jouer
    const playerState = toState(updated, userId)
    const sharedState = {...playerState}
    // on retire le color pour que chaque joueur gère sa propre couleur mais le reste est pareil
    delete sharedState.color
    // envoye le state à socket.io
    getIO().to(`game:${game.id}`)
      .emit("game:state", sharedState)
    // partie finie : on arrête les comptes à rebours et la pendule;
    // sinon, la pendule de l'adversaire est relancée
    if (result) {
      clearGame(game.id)
      stopClock(game.id)
    } else {
      scheduleClock(updated)
    }
    // 8. réponse au joueur qui a fait le coup
    res.json({ changed: true, ...playerState})
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

// utilisé par Router.js
export default router;

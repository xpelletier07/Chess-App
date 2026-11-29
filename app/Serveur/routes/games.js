import express from 'express';
import * as repository from '../repository/repository.js';
import { checkAuth } from '../middlewares/checkAuth.js';
import { optionalAuth } from '../middlewares/optionalAuth.js';
import { toState, getColor, getOpponentStatus } from '../utils/gameState.js';
import { Chess } from 'chess.js'
import { getIO, broadcastGameState } from '../realtime.js';

const router = express.Router();

// POST pour créer une nouvelle partie
router.post("/newGame", checkAuth, async (req, res) => {
  try {
    const creatorId = req.user.id;
    const code = String(Math.floor(100000 + Math.random() * 900000));
    await repository.createGame(code, creatorId);
    const game = await repository.findGameByCode(code);
    if (!game) {
      return res.status(404).json({ error: 'Partie non trouvée' });
    }
    return res.status(201).json({ game });
  }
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

    const code = req.params.code
    const playerId = req.user.id;
    const result = await repository.joinGame(code, playerId);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }

    return res.status(200).json(result);
  }
  catch (error) {
    console.error("Erreur dans POST /games/join", error);
    return res.status(500).json({ error: "Erreur serveur" });
  }
})

router.post('/:code/start', checkAuth, async (req, res) => {
  try {
    const game = await repository.startGame(req.params.code, req.user.id);
    if (!game) {
      return res.status(409).json({
        error: 'Seul le créateur peut démarrer une partie complète'
      });
    }
    return res.json({ game });
  } catch (error) {
    console.error('Erreur dans POST /games/:code/start', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/:code/forfeit', checkAuth, async (req, res) => {
  try {
    const result = await repository.forfeitGame(req.params.code, req.user.id);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    await broadcastGameState(req.params.code)

    return res.json(result);
  } catch (error) {
    console.error('Erreur dans POST /games/:code/forfeit', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Reconnexion: partie en cours que le joueur peut reprendre (retour dans les 60 secondes)
router.get('/active', checkAuth, async (req, res) => {
  try {
    const game = await repository.findActiveGame(req.user.id);
    return res.json({ game: game ?? null });
  } catch (error) {
    console.error('Erreur dans GET /games/active', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/history', checkAuth, async (req, res) => {
  try {
    const games = await repository.findHistoryGames(req.user.id);
    return res.json({ games });
  } catch (error) {
    return res.status(500).json({ error: 'Erreur lors de la récupération des parties' });
  }
});

router.get('/history/:id', async (req, res) => {
  const gameId = req.params.id;

  try {
    const game = await repository.pool.query('SELECT * FROM history_games WHERE id = $1', [gameId]);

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

// doit être AVANT '/:code', sinon Express prend "allGames" pour un code de partie
router.get('/allGames', async (req, res) => {
  try {
    const games = await repository.getAllGames()
    res.json({ games })
  } catch (error) {
    console.error('Erreur dans GET /games/allGames', error)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

router.get('/:code', checkAuth, async (req, res) => {
  try {
    const game = await repository.getLobbyInfo(req.params.code);
    if (!game) {
      return res.status(404).json({ error: 'Partie introuvable' });
    }
    return res.json({ game });
  } catch (error) {
    console.error('Erreur dans GET /games/:code', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/result', checkAuth, async (req, res) => {
  const { result, endedBy, winnerId = null, player1Id = req.user.id, player2Id = null } = req.body;
  const allowedResults = ['Victoire', 'Défaite', 'Nulle', 'Abandon'];
  const allowedEndReasons = ['checkmate', 'forfeit', 'draw', 'stalemate'];

  if (!allowedResults.includes(result) || !allowedEndReasons.includes(endedBy)) {
    return res.status(400).json({ error: 'Résultat de partie invalide' });
  }

  try {
    const game = await repository.createGameResult(result, endedBy, winnerId, player1Id, player2Id);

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

router.get('/details/:code', optionalAuth, async (req, res) => {
  const { code } = req.params
  const { since } = req.query
  try {
    const game = await repository.getDetailsGameByCode(code)
    if (!game) return res.status(404).json({ error: 'Partie introuvable' })

    // présence : le chargement initial compte aussi comme un signal
    const userId = req.user?.id ?? null
    const active = userId !== null && game.state === 'en cours'
    if (active) await repository.touchPlayer(game.id, userId)

    const state = toState(game, userId)
    const opponent = active ? getOpponentStatus(game, userId) : null
    // le statut de l'adversaire est renvoyé même si le plateau n'a pas changé
    if (since !== undefined && Number(since) === state.version) {
      return res.json({ changed: false, opponent })
    }
    res.json({ changed: true, ...state, opponent })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

// POST /games/:code/move : valide le coup avec chess.js puis le stocke
// Fait aussi le endgame 
router.post('/:code/move', checkAuth, async (req, res) => {
  const { code } = req.params
  const { from, to, promotion } = req.body
  const userId = req.user.id
  try {
    const game = await repository.getDetailsGameByCode(code)
    if (!game) return res.status(404).json({ error: 'Partie introuvable' })

    const color = getColor(game, userId)
    if (!color) return res.status(403).json({ error: "Tu ne joues pas dans cette partie" })
    if (game.state !== 'en cours') return res.status(409).json({ error: 'Partie non active' })

    const chess = new Chess()
    if (game.pgn) chess.loadPgn(game.pgn)
    if (chess.turn() !== color) return res.status(409).json({ error: "Ce n'est pas ton tour" })

    // chess.js lance une erreur si le coup est illégal
    try {
      chess.move({ from, to, promotion: promotion || 'q' })
    } catch {
      return res.status(400).json({ error: 'Coup illégal' })
    }

    // fin de partie : mat ou nulle
    let result = null
    if (chess.isGameOver()) {
      result = chess.isCheckmate() ? (color === 'w' ? 'white' : 'black') : 'draw'
    }

    await repository.saveMove(game.id, chess.pgn(), chess.fen(), result)

    // si la partie est finie, on l'enregistre dans history_games
    let winnerId = null
    let endedBy = null
    if (result) {
      await repository.setGameState(game.id, 'finished')

      const isDraw = result === 'draw'
      winnerId = isDraw ? null : userId
      endedBy = isDraw ? (chess.isStalemate() ? 'stalemate' : 'draw') : 'checkmate'

      await repository.createGameResult(
        isDraw ? 'Nulle' : 'Victoire',
        endedBy,
        winnerId,
        game.creator_id,
        game.joiner_id,
        game.id
      )
    }

    const updated = {
      ...game,
      pgn: chess.pgn(),
      fen: chess.fen(),
      result,
      move_count: game.move_count + 1,
      state: result ? 'finished' : game.state,
      last_winner_id: winnerId,
      last_ended_by: endedBy,
    }
    // changements pour socket.io
    const playerState = toState(updated, userId)
    const sharedState = {...playerState}
    // on retire le color pour que chaque joueur gère sa propre couleur mais le reste est pareil
    delete sharedState.color
    // envoye le state à socket.io
    getIO().to(`game:${game.id}`)
      .emit("game:state", sharedState)
    res.json({ changed: true, ...playerState})
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Erreur serveur' })
  }
})

export default router;

import { describe, it, mock, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { startServer, tokenFor, createMocks, resetMocks, serverModule } from "./helpers.js"

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
const WHITE_ID = 1 // créateur de la partie = blancs
const BLACK_ID = 2 // joueur qui a rejoint = noirs
const SPECTATOR_ID = 3

// partie de base renvoyée par le faux dépôt; chaque test peut la modifier avec makeGame({ ... })
function makeGame(overrides = {}) {
    return {
        id: 10,
        code: "123456",
        creator_id: WHITE_ID,
        joiner_id: BLACK_ID,
        state: "en cours",
        pgn: "",
        fen: START_FEN,
        result: null,
        move_count: 0,
        ...overrides
    }
}

// faux dépôt : aucune requête n'atteint PostgreSQL
const repo = createMocks(mock, {
    createGame: async () => {},
    findGameByCode: async (code) => ({ id: 10, code, creator_id: WHITE_ID }),
    getDetailsGameByCode: async () => makeGame(),
    saveMove: async () => true,
    setGameState: async () => {},
    startGame: async () => null,
    forfeitGame: async () => ({ winnerId: BLACK_ID }),
    joinGame: async () => ({ game: makeGame() }),
    findHistoryGames: async () => [],
    createGameResult: async (result, endedBy) => ({ id: 99, result, ended_by: endedBy }),
    getLobbyInfo: async () => null,
    getAllGames: async () => []
})
const pool = { query: mock.fn(async () => ({ rows: [] })) }
mock.module(serverModule("repository/repository.js"), { namedExports: { ...repo, pool } })

// faux socket.io : on vérifie seulement ce qui est envoyé à la salle de la partie
const emit = mock.fn()
const io = { to: mock.fn(() => ({ emit })) }
// fausse pendule : on vérifie seulement quand elle est lancée, arrêtée ou déclarée écoulée
const realtime = {
    scheduleClock: mock.fn(),
    stopClock: mock.fn(),
    endByTimeout: mock.fn(async () => ({}))
}
mock.module(serverModule("realtime.js"), { namedExports: { getIO: () => io, watchGame: () => {}, ...realtime } })

const { default: gamesRouter } = await import("../routes/games.js")

let api
before(async () => { api = await startServer(gamesRouter, "/games") })
after(() => api.close())
beforeEach(() => {
    resetMocks(repo)
    pool.query.mock.restore()
    pool.query.mock.resetCalls()
    emit.mock.resetCalls()
    io.to.mock.resetCalls()
    for (const fn of Object.values(realtime)) fn.mock.resetCalls()
})
afterEach(() => mock.restoreAll())

function silenceErrors() {
    mock.method(console, "error", () => {})
}

describe("routes protégées par checkAuth", () => {
    it("retourne 401 sans token", async () => {
        const res = await api.request("POST", "/games/newGame")
        assert.equal(res.status, 401)
        assert.equal(res.body.error, "Authentification requise")
    })

    it("retourne 401 avec un token invalide", async () => {
        const res = await api.request("POST", "/games/newGame", { token: "pas.un.jwt" })
        assert.equal(res.status, 401)
        assert.equal(res.body.error, "Token invalide ou expiré")
    })
})

describe("POST /games/newGame", () => {
    it("crée une partie avec un code à 6 chiffres pour le joueur connecté", async () => {
        const res = await api.request("POST", "/games/newGame", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 201)
        const [code, creatorId] = repo.createGame.mock.calls[0].arguments
        assert.match(code, /^\d{6}$/)
        assert.equal(creatorId, WHITE_ID)
        assert.equal(res.body.game.code, code)
    })

    it("retourne 404 si la partie créée est introuvable", async () => {
        repo.findGameByCode.mock.mockImplementation(async () => null)

        const res = await api.request("POST", "/games/newGame", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 404)
    })

    it("retourne 500 si la BD plante", async () => {
        silenceErrors()
        repo.createGame.mock.mockImplementation(async () => { throw new Error("BD hors ligne") })

        const res = await api.request("POST", "/games/newGame", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 500)
    })
})

describe("POST /games/join/:code", () => {
    it("rejoint la partie", async () => {
        const res = await api.request("POST", "/games/join/123456", { token: tokenFor(BLACK_ID) })

        assert.equal(res.status, 200)
        assert.deepEqual(repo.joinGame.mock.calls[0].arguments, ["123456", BLACK_ID])
    })

    it("renvoie le statut et l'erreur fournis par le dépôt", async () => {
        repo.joinGame.mock.mockImplementation(async () => ({ error: "Partie déjà complète", status: 409 }))

        const res = await api.request("POST", "/games/join/123456", { token: tokenFor(SPECTATOR_ID) })

        assert.equal(res.status, 409)
        assert.deepEqual(res.body, { error: "Partie déjà complète" })
    })
})

describe("POST /games/:code/start", () => {
    it("retourne 409 si le joueur n'est pas le créateur ou si la partie n'est pas complète", async () => {
        const res = await api.request("POST", "/games/123456/start", { token: tokenFor(BLACK_ID) })

        assert.equal(res.status, 409)
    })

    it("démarre la partie", async () => {
        repo.startGame.mock.mockImplementation(async () => makeGame())

        const res = await api.request("POST", "/games/123456/start", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 200)
        assert.equal(res.body.game.state, "en cours")
        assert.deepEqual(repo.startGame.mock.calls[0].arguments, ["123456", WHITE_ID])
        // la pendule des blancs est lancée
        assert.equal(realtime.scheduleClock.mock.callCount(), 1)
    })
})

describe("POST /games/:code/forfeit", () => {
    it("renvoie l'erreur du dépôt sans rien envoyer aux sockets", async () => {
        repo.forfeitGame.mock.mockImplementation(async () => ({ error: "Partie non active", status: 409 }))

        const res = await api.request("POST", "/games/123456/forfeit", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 409)
        assert.equal(emit.mock.callCount(), 0)
    })

    it("enregistre l'abandon et diffuse le nouvel état à la salle de la partie", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({ state: "finished", last_winner_id: BLACK_ID, last_ended_by: "forfeit" }))

        const res = await api.request("POST", "/games/123456/forfeit", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 200)
        assert.equal(io.to.mock.calls[0].arguments[0], "game:10")
        const [event, state] = emit.mock.calls[0].arguments
        assert.equal(event, "game:state")
        assert.equal(state.state, "finished")
        assert.equal(state.endedBy, "forfeit")
        assert.equal(state.winnerColor, "b")
        assert.equal("color" in state, false, "l'état partagé ne doit pas contenir la couleur d'un joueur")
    })
})

describe("GET /games/history", () => {
    it("retourne l'historique du joueur connecté", async () => {
        const games = [{ id: 1, result: "Victoire" }]
        repo.findHistoryGames.mock.mockImplementation(async () => games)

        const res = await api.request("GET", "/games/history", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, { games })
        assert.deepEqual(repo.findHistoryGames.mock.calls[0].arguments, [WHITE_ID])
    })
})

describe("GET /games/history/:id", () => {
    it("retourne 404 si la partie n'existe pas", async () => {
        const res = await api.request("GET", "/games/history/42")

        assert.equal(res.status, 404)
        assert.deepEqual(pool.query.mock.calls[0].arguments[1], ["42"])
    })

    it("retourne la partie de l'historique", async () => {
        pool.query.mock.mockImplementation(async () => ({ rows: [{ id: 42, result: "Nulle" }] }))

        const res = await api.request("GET", "/games/history/42")

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, { game: { id: 42, result: "Nulle" } })
    })
})

describe("GET /games/allGames", () => {
    it("est accessible sans être connecté", async () => {
        repo.getAllGames.mock.mockImplementation(async () => [makeGame()])

        const res = await api.request("GET", "/games/allGames")

        assert.equal(res.status, 200)
        assert.equal(res.body.games.length, 1)
        // vérifie que "allGames" n'est pas pris pour un code de partie
        assert.equal(repo.getLobbyInfo.mock.callCount(), 0)
    })
})

describe("GET /games/:code", () => {
    it("retourne 404 si le lobby est introuvable", async () => {
        const res = await api.request("GET", "/games/000000", { token: tokenFor(WHITE_ID) })
        assert.equal(res.status, 404)
    })

    it("retourne les infos du lobby", async () => {
        repo.getLobbyInfo.mock.mockImplementation(async (code) => ({ code, state: "attente" }))

        const res = await api.request("GET", "/games/123456", { token: tokenFor(WHITE_ID) })

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, { game: { code: "123456", state: "attente" } })
    })
})

describe("POST /games/result", () => {
    it("retourne 400 si le résultat ou la raison de fin est invalide", async () => {
        const res = await api.request("POST", "/games/result", {
            token: tokenFor(WHITE_ID),
            body: { result: "Gagné", endedBy: "checkmate" }
        })
        assert.equal(res.status, 400)
        assert.equal(repo.createGameResult.mock.callCount(), 0)
    })

    it("enregistre un abandon avec le joueur connecté comme player1 par défaut", async () => {
        const res = await api.request("POST", "/games/result", {
            token: tokenFor(WHITE_ID),
            body: { result: "Abandon", endedBy: "forfeit" }
        })

        assert.equal(res.status, 201)
        assert.equal(res.body.game.message, "Vous avez abandonné la partie.")
        assert.deepEqual(repo.createGameResult.mock.calls[0].arguments, ["Abandon", "forfeit", null, WHITE_ID, null])
    })

    it("construit le message de fin pour les autres résultats", async () => {
        const res = await api.request("POST", "/games/result", {
            token: tokenFor(WHITE_ID),
            body: { result: "Nulle", endedBy: "stalemate" }
        })

        assert.equal(res.status, 201)
        assert.equal(res.body.game.message, "La partie est terminée: Nulle.")
    })
})

describe("GET /games/details/:code", () => {
    it("retourne 404 si la partie est introuvable", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () => null)

        const res = await api.request("GET", "/games/details/000000")

        assert.equal(res.status, 404)
    })

    it("donne la couleur du joueur connecté", async () => {
        const res = await api.request("GET", "/games/details/123456", { token: tokenFor(BLACK_ID) })

        assert.equal(res.status, 200)
        assert.equal(res.body.changed, true)
        assert.equal(res.body.color, "b")
        assert.equal(res.body.turn, "w")
    })

    it("traite un visiteur sans token comme un spectateur (color = null)", async () => {
        const res = await api.request("GET", "/games/details/123456")

        assert.equal(res.status, 200)
        assert.equal(res.body.color, null)
    })

    it("retourne 401 si un token est fourni mais invalide", async () => {
        const res = await api.request("GET", "/games/details/123456", { token: "pas.un.jwt" })
        assert.equal(res.status, 401)
    })

    it("retourne { changed: false } si la version demandée est déjà la bonne", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () => makeGame({ move_count: 4 }))

        const res = await api.request("GET", "/games/details/123456?since=4")

        assert.deepEqual(res.body, { changed: false })
    })
})

describe("POST /games/:code/move", () => {
    function move(userId, body) {
        return api.request("POST", "/games/123456/move", { token: tokenFor(userId), body })
    }

    it("retourne 404 si la partie est introuvable", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () => null)

        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 404)
    })

    it("retourne 403 pour un spectateur", async () => {
        const res = await move(SPECTATOR_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 403)
        assert.equal(repo.saveMove.mock.callCount(), 0)
    })

    it("retourne 409 si la partie n'est pas en cours", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () => makeGame({ state: "finished" }))

        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 409)
        assert.equal(res.body.error, "Partie non active")
    })

    it("retourne 409 si ce n'est pas le tour du joueur", async () => {
        const res = await move(BLACK_ID, { from: "e7", to: "e5" })

        assert.equal(res.status, 409)
        assert.equal(res.body.error, "Ce n'est pas ton tour")
    })

    it("retourne 400 pour un coup illégal", async () => {
        const res = await move(WHITE_ID, { from: "e2", to: "e5" })

        assert.equal(res.status, 400)
        assert.equal(repo.saveMove.mock.callCount(), 0)
    })

    it("enregistre un coup légal et le diffuse aux sockets", async () => {
        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 200)
        assert.equal(res.body.color, "w")
        assert.equal(res.body.turn, "b")
        assert.deepEqual(res.body.history, ["e4"])
        assert.deepEqual(res.body.lastMove, { from: "e2", to: "e4" })
        assert.equal(res.body.version, 1)

        const [gameId, pgn, fen, result] = repo.saveMove.mock.calls[0].arguments
        assert.equal(gameId, 10)
        assert.match(pgn, /1\. e4/)
        assert.equal(fen, "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1")
        assert.equal(result, null)
        assert.equal(repo.setGameState.mock.callCount(), 0)

        assert.equal(io.to.mock.calls[0].arguments[0], "game:10")
        const [event, shared] = emit.mock.calls[0].arguments
        assert.equal(event, "game:state")
        assert.equal("color" in shared, false)
    })

    it("termine la partie et l'enregistre dans l'historique en cas d'échec et mat", async () => {
        // mat du berger inversé (le plus court) : 1. f3 e5 2. g4 Qh4#
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({ pgn: "1. f3 e5 2. g4", move_count: 3 }))

        const res = await move(BLACK_ID, { from: "d8", to: "h4" })

        assert.equal(res.status, 200)
        assert.equal(res.body.state, "finished")
        assert.equal(res.body.result, "black")
        assert.equal(res.body.endedBy, "checkmate")
        assert.equal(res.body.winnerId, BLACK_ID)
        assert.equal(res.body.winnerColor, "b")
        assert.deepEqual(repo.setGameState.mock.calls[0].arguments, [10, "finished"])
        assert.deepEqual(repo.createGameResult.mock.calls[0].arguments,
            ["Victoire", "checkmate", BLACK_ID, WHITE_ID, BLACK_ID, 10])
    })
})

describe("pendule (5 minutes par joueur)", () => {
    function move(userId, body) {
        return api.request("POST", "/games/123456/move", { token: tokenFor(userId), body })
    }

    it("l'état envoyé contient le temps restant, calculé par le serveur", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({ white_ms: 300_000, black_ms: 200_000, turn_started_at: Date.now() - 10_000 }))

        const res = await api.request("GET", "/games/details/123456")

        assert.equal(res.body.clock.running, "w")
        // environ 10 s de moins pour les blancs; les noirs ne bougent pas
        assert.ok(res.body.clock.white <= 290_000 && res.body.clock.white > 285_000)
        assert.equal(res.body.clock.black, 200_000)
    })

    it("un coup retire le temps écoulé au joueur et lance la pendule de l'adversaire", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({ white_ms: 300_000, black_ms: 300_000, turn_started_at: Date.now() - 20_000 }))

        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 200)
        const [, , , , clock, moveCount] = repo.saveMove.mock.calls[0].arguments
        assert.ok(clock.whiteMs <= 280_000 && clock.whiteMs > 275_000)
        assert.equal(clock.blackMs, 300_000)
        assert.ok(clock.turnStartedAt > 0)
        assert.equal(moveCount, 0)
        assert.equal(res.body.clock.running, "b")
        assert.equal(realtime.scheduleClock.mock.callCount(), 1)
    })

    it("refuse le coup si le temps du joueur est écoulé et termine la partie au temps", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({ white_ms: 5_000, black_ms: 300_000, turn_started_at: Date.now() - 6_000 }))

        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 409)
        assert.equal(res.body.error, "Temps écoulé")
        assert.equal(repo.saveMove.mock.callCount(), 0)
        assert.deepEqual(realtime.endByTimeout.mock.calls[0].arguments, [10, "123456"])
    })

    it("refuse un coup joué sur une position périmée", async () => {
        repo.saveMove.mock.mockImplementation(async () => false)

        const res = await move(WHITE_ID, { from: "e2", to: "e4" })

        assert.equal(res.status, 409)
        assert.equal(emit.mock.callCount(), 0)
    })

    it("arrête la pendule à l'échec et mat", async () => {
        repo.getDetailsGameByCode.mock.mockImplementation(async () =>
            makeGame({
                pgn: "1. f3 e5 2. g4",
                fen: "rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2",
                move_count: 3,
                turn_started_at: Date.now()
            }))

        const res = await move(BLACK_ID, { from: "d8", to: "h4" })

        assert.equal(res.status, 200)
        assert.equal(repo.saveMove.mock.calls[0].arguments[4].turnStartedAt, null)
        assert.equal(res.body.clock.running, null)
        assert.equal(realtime.stopClock.mock.callCount(), 1)
        assert.equal(realtime.scheduleClock.mock.callCount(), 0)
    })
})

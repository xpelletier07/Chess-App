// Tests du temps réel avec un vrai serveur socket.io et de vrais clients.
// Seul le dépôt (PostgreSQL) est remplacé par de fausses fonctions.
import { describe, it, mock, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import express from "express"
import { io as connectClient } from "socket.io-client"
import { tokenFor, createMocks, resetMocks, serverModule } from "./helpers.js"

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
const WHITE_ID = 1 // créateur de la partie = blancs
const BLACK_ID = 2 // joueur qui a rejoint = noirs
const SPECTATOR_ID = 3
const CODE = "123456"
const GAME_ID = 10

function makeGame() {
    return {
        id: GAME_ID,
        code: CODE,
        creator_id: WHITE_ID,
        joiner_id: BLACK_ID,
        creator_username: "blanc",
        joiner_username: "noir",
        state: "en cours",
        pgn: "",
        fen: START_FEN,
        result: null,
        move_count: 0
    }
}

// faux dépôt : aucune requête n'atteint PostgreSQL
const repo = createMocks(mock, {
    getDetailsGameByCode: async () => makeGame(),
    saveMove: async () => true,
    setGameState: async () => {},
    createGameResult: async () => ({}),
    forfeitGame: async () => ({ error: "test" }),
    findActiveGame: async () => null,
    findOngoingGames: async () => [],
    timeoutGame: async () => ({ winnerId: BLACK_ID })
})
mock.module(serverModule("repository/repository.js"), { namedExports: { ...repo, pool: {} } })

const { attachRealtime, scheduleClock, stopClock } = await import("../realtime.js")
const { default: gamesRouter } = await import("../routes/games.js")
const presence = await import("../presence.js")

let url
let ioServer
let clients = []

before(async () => {
    const app = express()
    app.use(express.json())
    app.use("/games", gamesRouter)
    const server = createServer(app)
    ioServer = attachRealtime(server)
    server.listen(0)
    await once(server, "listening")
    url = `http://localhost:${server.address().port}`
})

after(() => ioServer.close())

beforeEach(() => resetMocks(repo))

afterEach(async () => {
    for (const client of clients) client.disconnect()
    clients = []
    // laisse le serveur traiter les déconnexions, puis arrête les comptes à rebours
    await new Promise((resolve) => setTimeout(resolve, 50))
    presence.clearGame(GAME_ID)
    stopClock(GAME_ID)
})

// connecte un client (userId null = invité) et le fait entrer dans la partie
async function joinAs(userId) {
    const client = connectClient(url, {
        auth: userId === null ? {} : { token: tokenFor(userId) },
        transports: ["websocket"],
        forceNew: true
    })
    clients.push(client)
    await once(client, "connect")
    const ack = await client.emitWithAck("game:join", { code: CODE })
    assert.equal(ack.ok, true)
    return { client, ack }
}

// attend un événement (qui respecte match), avec une limite de temps pour ne pas bloquer le test
function waitFor(client, event, match = () => true, ms = 2000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`"${event}" jamais reçu`)), ms)
        client.on(event, function handler(data) {
            if (!match(data)) return
            clearTimeout(timer)
            client.off(event, handler)
            resolve(data)
        })
    })
}

function postMove(userId, body) {
    return fetch(`${url}/games/${CODE}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(userId)}` },
        body: JSON.stringify(body)
    })
}

describe("temps réel (socket.io)", () => {
    it("le coup d'un joueur arrive à son adversaire", async () => {
        await joinAs(WHITE_ID)
        const { client: black } = await joinAs(BLACK_ID)
        const received = waitFor(black, "game:state")

        const res = await postMove(WHITE_ID, { from: "e2", to: "e4" })
        assert.equal(res.status, 200)

        const state = await received
        assert.deepEqual(state.history, ["e4"])
        assert.deepEqual(state.lastMove, { from: "e2", to: "e4" })
        assert.equal(state.turn, "b")
        // chaque client garde sa propre couleur
        assert.equal("color" in state, false)
    })

    it("un spectateur ne peut pas jouer", async () => {
        const { client: white } = await joinAs(WHITE_ID)
        const { ack } = await joinAs(SPECTATOR_ID)
        assert.equal(ack.role, "spectator")

        let moveBroadcast = false
        white.on("game:state", () => { moveBroadcast = true })

        const res = await postMove(SPECTATOR_ID, { from: "e2", to: "e4" })
        assert.equal(res.status, 403)
        assert.equal(repo.saveMove.mock.callCount(), 0)

        // aucun coup ne doit être diffusé aux joueurs
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.equal(moveBroadcast, false)
    })

    it("un joueur qui se déconnecte est annoncé hors ligne à son adversaire", async () => {
        const { client: white } = await joinAs(WHITE_ID)
        const { client: black } = await joinAs(BLACK_ID)
        // les blancs ont aussi reçu "en ligne" quand les noirs sont arrivés : on attend "hors ligne"
        const received = waitFor(white, "game:opponent", (status) => status.online === false)

        black.disconnect()

        const status = await received
        assert.equal(status.name, "noir")
        assert.equal(status.online, false)
        // le compte à rebours de reconnexion (60 s) a commencé
        assert.ok(status.secondsLeft > 0 && status.secondsLeft <= 60)
    })

    it("un joueur qui épuise son temps perd, et tout le monde le voit", async () => {
        const { client: white } = await joinAs(WHITE_ID)
        const { client: spectator } = await joinAs(SPECTATOR_ID)
        // après la fin au temps, la base renvoie la partie terminée
        repo.getDetailsGameByCode.mock.mockImplementation(async () => ({
            ...makeGame(), state: "finished", result: "black", white_ms: 0,
            last_winner_id: BLACK_ID, last_ended_by: "timeout"
        }))
        const forWhite = waitFor(white, "game:state", (s) => s.state === "finished")
        const forSpectator = waitFor(spectator, "game:state", (s) => s.state === "finished")

        // il reste 100 ms aux blancs : le minuteur du serveur termine la partie
        scheduleClock({ ...makeGame(), white_ms: 100, turn_started_at: Date.now() })

        const state = await forWhite
        await forSpectator
        assert.deepEqual(repo.timeoutGame.mock.calls[0].arguments, [CODE])
        assert.equal(state.endedBy, "timeout")
        assert.equal(state.winnerColor, "b")
        assert.equal(state.clock.white, 0)
        assert.equal(state.clock.running, null)
    })
})

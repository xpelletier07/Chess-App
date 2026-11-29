import { describe, it, mock, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { startServer, createMocks, resetMocks, serverModule } from "./helpers.js"

// le routeur de classement importe directement rankingRepository.js (pas le barrel)
const ranking = createMocks(mock, {
    getLeaderboard: async () => []
})
mock.module(serverModule("repository/rankingRepository.js"), { namedExports: ranking })

const { default: rankingRouter } = await import("../routes/ranking.js")

describe("GET /ranking", () => {
    let api
    before(async () => { api = await startServer(rankingRouter, "/ranking") })
    after(() => api.close())
    beforeEach(() => resetMocks(ranking))
    afterEach(() => mock.restoreAll())

    it("retourne la liste des joueurs du classement", async () => {
        const players = [
            { id: 1, username: "alice", elo: 1250, rank: 1 },
            { id: 2, username: "bob", elo: 1180, rank: 2 }
        ]
        ranking.getLeaderboard.mock.mockImplementation(async () => players)

        const res = await api.request("GET", "/ranking")

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, { players })
    })

    it("retourne 500 si la base de données plante", async () => {
        mock.method(console, "error", () => {})
        ranking.getLeaderboard.mock.mockImplementation(async () => { throw new Error("BD hors ligne") })

        const res = await api.request("GET", "/ranking")

        assert.equal(res.status, 500)
        assert.deepEqual(res.body, { error: "Erreur serveur" })
    })
})

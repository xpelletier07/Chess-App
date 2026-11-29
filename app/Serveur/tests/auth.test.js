import { describe, it, mock, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import bcrypt from "bcrypt"
import jwt from "jsonwebtoken"
import { startServer, createMocks, resetMocks, serverModule } from "./helpers.js"

// faux dépôt : aucune requête n'atteint PostgreSQL
const repo = createMocks(mock, {
    findUserByEmailOrUsername: async () => null,
    createUser: async (username, email) => ({ id: 1, username, email, created_at: "2026-11-28T00:00:00.000Z" }),
    findUserByEmail: async () => null,
    findOrCreateGithubUser: async (githubId, username) => ({ id: 7, username }),
    userEmailExists: async () => false
})
mock.module(serverModule("repository/repository.js"), { namedExports: repo })

const { default: authRouter } = await import("../routes/auth.js")

let api
before(async () => { api = await startServer(authRouter, "/auth") })
after(() => api.close())
beforeEach(() => resetMocks(repo))
afterEach(() => mock.restoreAll())

// cache les console.error attendus dans les tests d'erreur
function silenceErrors() {
    mock.method(console, "error", () => {})
}

describe("POST /auth/signup", () => {
    const valid = { nom_utilisateur: "  alice ", email: " Alice@Example.COM ", password: "motdepasse" }

    it("retourne 400 s'il manque un champ", async () => {
        const res = await api.request("POST", "/auth/signup", { body: { email: "a@b.ca" } })
        assert.equal(res.status, 400)
        assert.equal(res.body.error, "Nom d'utilisateur, email et mot de passe requis")
    })

    it("retourne 400 si l'email est mal formé", async () => {
        const res = await api.request("POST", "/auth/signup", { body: { ...valid, email: "pas-un-email" } })
        assert.equal(res.status, 400)
        assert.equal(res.body.error, "Format d'email invalide")
    })

    it("retourne 400 si le mot de passe a moins de 8 caractères", async () => {
        const res = await api.request("POST", "/auth/signup", { body: { ...valid, password: "court" } })
        assert.equal(res.status, 400)
        assert.equal(res.body.error, "Le mot de passe doit contenir au moins 8 caractères")
    })

    it("retourne 409 si l'email ou le nom d'utilisateur existe déjà", async () => {
        repo.findUserByEmailOrUsername.mock.mockImplementation(async () => ({ id: 3 }))

        const res = await api.request("POST", "/auth/signup", { body: valid })

        assert.equal(res.status, 409)
        assert.equal(repo.createUser.mock.callCount(), 0)
    })

    it("crée l'utilisateur avec un email normalisé et un mot de passe haché", async () => {
        const res = await api.request("POST", "/auth/signup", { body: valid })

        assert.equal(res.status, 201)
        assert.deepEqual(res.body.user, {
            id: 1,
            nom_utilisateur: "alice",
            email: "alice@example.com",
            cree_le: "2026-11-28T00:00:00.000Z"
        })
        const [username, email, hash] = repo.createUser.mock.calls[0].arguments
        assert.equal(username, "alice")
        assert.equal(email, "alice@example.com")
        assert.notEqual(hash, "motdepasse")
        assert.ok(await bcrypt.compare("motdepasse", hash))
    })

    it("retourne 409 si la BD signale un doublon (code 23505)", async () => {
        repo.createUser.mock.mockImplementation(async () => {
            throw Object.assign(new Error("duplicate"), { code: "23505" })
        })

        const res = await api.request("POST", "/auth/signup", { body: valid })

        assert.equal(res.status, 409)
    })

    it("retourne 500 pour une autre erreur de BD", async () => {
        silenceErrors()
        repo.createUser.mock.mockImplementation(async () => { throw new Error("BD hors ligne") })

        const res = await api.request("POST", "/auth/signup", { body: valid })

        assert.equal(res.status, 500)
    })
})

describe("POST /auth/login", () => {
    let storedUser
    before(async () => {
        storedUser = {
            id: 4,
            username: "bob",
            email: "bob@example.com",
            password: await bcrypt.hash("bonmotdepasse", 4)
        }
    })

    it("retourne 400 s'il manque l'email ou le mot de passe", async () => {
        const res = await api.request("POST", "/auth/login", { body: { email: "bob@example.com" } })
        assert.equal(res.status, 400)
    })

    it("retourne 401 si l'utilisateur n'existe pas", async () => {
        const res = await api.request("POST", "/auth/login", {
            body: { email: "inconnu@example.com", password: "bonmotdepasse" }
        })
        assert.equal(res.status, 401)
        assert.equal(res.body.error, "Email ou mot de passe incorrect")
    })

    it("retourne 401 si le mot de passe est mauvais", async () => {
        repo.findUserByEmail.mock.mockImplementation(async () => storedUser)

        const res = await api.request("POST", "/auth/login", {
            body: { email: "bob@example.com", password: "mauvais" }
        })

        assert.equal(res.status, 401)
        assert.equal(res.body.error, "Email ou mot de passe incorrect")
    })

    it("retourne un JWT valide si les identifiants sont bons", async () => {
        repo.findUserByEmail.mock.mockImplementation(async () => storedUser)

        const res = await api.request("POST", "/auth/login", {
            body: { email: "  BOB@example.com ", password: "bonmotdepasse" }
        })

        assert.equal(res.status, 200)
        assert.equal(repo.findUserByEmail.mock.calls[0].arguments[0], "bob@example.com")
        assert.deepEqual(res.body.user, { id: 4, nom_utilisateur: "bob", email: "bob@example.com" })
        const payload = jwt.verify(res.body.token, process.env.JWT_SECRET)
        assert.equal(payload.id, 4)
        assert.equal(payload.nom_utilisateur, "bob")
    })
})

describe("POST /auth/check-email", () => {
    it("retourne 400 si l'email est absent", async () => {
        const res = await api.request("POST", "/auth/check-email", { body: {} })
        assert.equal(res.status, 400)
    })

    it("indique si l'email existe déjà", async () => {
        repo.userEmailExists.mock.mockImplementation(async () => true)

        const res = await api.request("POST", "/auth/check-email", { body: { email: " A@B.CA " } })

        assert.equal(res.status, 200)
        assert.deepEqual(res.body, { exists: true })
        assert.equal(repo.userEmailExists.mock.calls[0].arguments[0], "a@b.ca")
    })
})

describe("OAuth GitHub", () => {
    beforeEach(() => {
        process.env.GITHUB_CLIENT_ID = "client-id-test"
        process.env.GITHUB_CLIENT_SECRET = "client-secret-test"
        process.env.CLIENT_URL = "http://client.test"
    })
    afterEach(() => {
        delete process.env.GITHUB_CLIENT_ID
        delete process.env.GITHUB_CLIENT_SECRET
        delete process.env.CLIENT_URL
    })

    it("GET /auth/github redirige vers le login si GitHub n'est pas configuré", async () => {
        delete process.env.GITHUB_CLIENT_ID

        const res = await api.request("GET", "/auth/github")

        assert.equal(res.status, 302)
        assert.equal(res.headers.get("location"), "http://client.test/login?oauth_error=github_not_configured")
    })

    it("GET /auth/github pose le cookie state et redirige vers GitHub", async () => {
        const res = await api.request("GET", "/auth/github")

        assert.equal(res.status, 302)
        const location = new URL(res.headers.get("location"))
        assert.equal(location.origin + location.pathname, "https://github.com/login/oauth/authorize")
        assert.equal(location.searchParams.get("client_id"), "client-id-test")
        const state = location.searchParams.get("state")
        assert.match(state, /^[0-9a-f]{64}$/)
        assert.match(res.headers.get("set-cookie"), new RegExp(`github_oauth_state=${state};`))
    })

    it("GET /auth/github/callback refuse un state qui ne correspond pas au cookie", async () => {
        const res = await api.request("GET", "/auth/github/callback?code=abc&state=faux", {
            headers: { Cookie: "github_oauth_state=autre" }
        })

        assert.equal(res.status, 302)
        assert.equal(res.headers.get("location"), "http://client.test/login?oauth_error=invalid_state")
    })

    it("GET /auth/github/callback crée la session si GitHub valide le code", async () => {
        // remplace les appels vers GitHub par de fausses réponses
        mock.method(globalThis, "fetch", async (url) => {
            if (String(url).startsWith("https://github.com/login/oauth/access_token")) {
                return Response.json({ access_token: "gh-token" })
            }
            if (String(url) === "https://api.github.com/user") {
                return Response.json({ id: 12345, login: "octocat" })
            }
            throw new Error(`fetch inattendu : ${url}`)
        })

        const res = await api.request("GET", "/auth/github/callback?code=abc&state=bon", {
            headers: { Cookie: "github_oauth_state=bon" }
        })

        assert.equal(res.status, 302)
        assert.deepEqual(repo.findOrCreateGithubUser.mock.calls[0].arguments, ["12345", "octocat"])
        const location = new URL(res.headers.get("location"))
        assert.equal(location.origin + location.pathname, "http://client.test/auth/github/callback")
        const token = new URLSearchParams(location.hash.slice(1)).get("token")
        assert.equal(jwt.verify(token, process.env.JWT_SECRET).id, 7)
    })

    it("GET /auth/github/callback redirige avec oauth_failed si GitHub refuse le code", async () => {
        silenceErrors()
        mock.method(globalThis, "fetch", async () => Response.json({ error: "bad_verification_code" }))

        const res = await api.request("GET", "/auth/github/callback?code=abc&state=bon", {
            headers: { Cookie: "github_oauth_state=bon" }
        })

        assert.equal(res.headers.get("location"), "http://client.test/login?oauth_error=oauth_failed")
        assert.equal(repo.findOrCreateGithubUser.mock.callCount(), 0)
    })
})

// Outils partagés par les tests des routes.
// On monte un routeur sur une petite app Express (sans app.js, qui lance le vrai serveur)
// et on l'appelle avec de vraies requêtes HTTP.
import express from "express"
import jwt from "jsonwebtoken"
import { once } from "node:events"

// checkAuth lit JWT_SECRET à chaque requête : il faut une valeur pour signer nos tokens de test
process.env.JWT_SECRET ??= "secret-de-test"

// on garde le vrai fetch : certains tests remplacent globalThis.fetch (OAuth GitHub)
const realFetch = globalThis.fetch

// démarre une app Express avec le routeur monté sur `base`, sur un port libre
export async function startServer(router, base) {
    const app = express()
    app.use(express.json())
    app.use(base, router)
    const server = app.listen(0)
    await once(server, "listening")
    const url = `http://localhost:${server.address().port}`

    // envoie une requête et retourne { status, headers, body } (body = JSON ou null)
    async function request(method, path, { body, token, headers = {} } = {}) {
        const response = await realFetch(url + path, {
            method,
            redirect: "manual",
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...headers
            },
            body: body !== undefined ? JSON.stringify(body) : undefined
        })
        const text = await response.text()
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { json = null }
        return { status: response.status, headers: response.headers, body: json }
    }

    return { request, close: () => new Promise((resolve) => server.close(resolve)) }
}

// crée un JWT valide pour un utilisateur de test
export function tokenFor(id, nom_utilisateur = `joueur${id}`) {
    return jwt.sign({ id, nom_utilisateur }, process.env.JWT_SECRET, { expiresIn: "1h" })
}

// crée un objet de fausses fonctions (mock.fn) à partir de { nom: implémentationParDéfaut }
export function createMocks(mock, defaults) {
    return Object.fromEntries(
        Object.entries(defaults).map(([name, impl]) => [name, mock.fn(impl)])
    )
}

// remet chaque fausse fonction à son implémentation par défaut et efface ses appels
export function resetMocks(mocks) {
    for (const fn of Object.values(mocks)) {
        fn.mock.restore()
        fn.mock.resetCalls()
    }
}

// chemin absolu d'un module du serveur, pour mock.module()
export function serverModule(relativePath) {
    return new URL(`../${relativePath}`, import.meta.url).href
}

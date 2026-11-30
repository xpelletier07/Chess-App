// Centralise l'URL de l'API pour ne pas la répéter dans chaque page
export const SERVER_URL = import.meta.env.DEV ? 'http://localhost:3000' : window.location.origin
export const API_BASE_URL = import.meta.env.VITE_API_URL || `${SERVER_URL}/api`
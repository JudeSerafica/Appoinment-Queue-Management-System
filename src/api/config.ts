const API_BASE: string =
  (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/+$/, '') ||
  'http://localhost/AppointmenManagements/api'

export default API_BASE

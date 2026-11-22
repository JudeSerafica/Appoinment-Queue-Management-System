import API_BASE from './config'
import { isEnvelope, newPayloadSession, openEnvelope, resetServerKey, sealBody } from './payloadCrypto'

type JsonRecord = Record<string, unknown>

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Request body; encrypted before it is sent */
  json?: unknown
}

export type ApiResult<T> =
  | { success: true; message: string; data: T }
  | { success: false; message: string }

export interface AuthUser {
  name: string
  role: 'user' | 'admin'
}

export interface ProfileData {
  name: string
  email: string
  phone: string | null
}

export interface AppointmentData {
  id: number
  queue_number: number
  user_name?: string
  service_name: string
  appointment_date: string
  appointment_time: string
  estimated_end?: string
  status: string
}

export interface ServiceData {
  id: number
  name: string
  description: string
  duration: number
  is_active: boolean
}

export interface SlotData {
  id: number
  service_id: number
  service_name: string
  slot_date: string
  slot_time: string
  capacity: number
  available_capacity: number
}

interface LoginCredentials {
  email: string
  password: string
}

interface RegisterData {
  name: string
  email: string
  password: string
}

interface ProfileUpdate {
  name?: string
  phone?: string
}

interface AppointmentCreate {
  service_id: number
  slot_id: number
  notes?: string
}

interface ServiceWrite {
  name: string
  description: string
  duration: number
}

interface ServiceUpdate extends ServiceWrite {
  id: number
  is_active: number
}

interface SlotCreate {
  service_id: number
  slot_date: string
  slot_time: string
  capacity: number
}

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const requiredRecord = (value: unknown, label: string): JsonRecord => {
  if (!isRecord(value)) throw new Error(`Invalid ${label} response`)
  return value
}

const stringField = (record: JsonRecord, key: string): string =>
  typeof record[key] === 'string' ? record[key] as string : ''

const numberField = (record: JsonRecord, key: string): number => {
  const value = Number(record[key])
  if (!Number.isFinite(value)) throw new Error(`Invalid ${key} in API response`)
  return value
}

const recordList = <T>(value: unknown, map: (record: JsonRecord) => T): T[] => {
  if (!Array.isArray(value)) throw new Error('Invalid list response from API')
  return value.map(item => map(requiredRecord(item, 'list item')))
}

const safeFailureMessage = (status: number): string => {
  if (status === 401) return 'Please sign in again.'
  if (status === 403) return 'You do not have permission to perform this action.'
  if (status === 404) return 'The requested item was not found.'
  if (status === 409) return 'This request conflicts with existing information.'
  if (status >= 500) return 'The server could not complete the request.'
  return 'Please check the request and try again.'
}

async function request<T>(
  path: string,
  init: RequestOptions,
  select: (data: unknown) => T,
  retried = false,
): Promise<ApiResult<T>> {
  const method = init.method ?? 'GET'
  // A new AES key for this request, wrapped with the server's RSA key (see payloadCrypto.ts)
  const session = await newPayloadSession()

  const headers = new Headers()
  // CSRF protection: the API rejects data-changing requests without this header,
  // and other websites cannot add it to requests they send
  headers.set('X-Requested-With', 'AQMS')
  headers.set('X-AQMS-Key', session.header)
  // ngrok's free plan shows a warning page instead of the API unless this header is sent.
  if (API_BASE.includes('ngrok')) headers.set('ngrok-skip-browser-warning', 'true')

  // Request bodies are always encrypted; the Network tab shows only {"iv", "data"}
  let requestBody: string | undefined
  if (method !== 'GET') {
    headers.set('Content-Type', 'application/json')
    requestBody = await sealBody(session, init.json ?? {})
  }

  // The login token is an HttpOnly cookie set by the API. JavaScript never sees it;
  // 'include' tells the browser to send it with every API request.
  const response = await fetch(`${API_BASE}${path}`, {
    method, headers, body: requestBody, credentials: 'include',
  })

  // Expired or invalid login: clear it and send the user back to sign in.
  // (/auth/* returns 401 for wrong credentials, so it is excluded.)
  if (response.status === 401 && !path.startsWith('/auth/') && localStorage.getItem('user')) {
    let role = ''
    try { role = JSON.parse(localStorage.getItem('user') || '{}').role ?? '' } catch { /* ignore */ }
    localStorage.removeItem('token')
    localStorage.removeItem('user')
    localStorage.removeItem('isAdminLoggedIn')
    try { sessionStorage.setItem('sessionExpired', '1') } catch { /* ignore */ }
    window.location.assign(role === 'admin' ? '/admin' : '/login')
    return { success: false, message: 'Your session has expired. Please log in again.' }
  }

  let body: unknown

  try {
    body = await response.json()
  } catch {
    throw new Error('The server returned an invalid response.')
  }

  if (isEnvelope(body)) {
    body = await openEnvelope(session, body)
  } else if (isRecord(body) && body.code === 'payload_key' && !retried) {
    // The server's key pair was replaced: fetch the new public key and try once more
    resetServerKey()
    return request(path, init, select, true)
  }

  const envelope = requiredRecord(body, 'API')
  if (!response.ok || envelope.success !== true) {
    // Show the server's validation message (4xx) when it gives one; hide 5xx details
    const serverMessage = typeof envelope.message === 'string' ? envelope.message.trim() : ''
    const useServerMessage = serverMessage !== '' && response.status >= 400 && response.status < 500
    return {
      success: false,
      message: useServerMessage ? serverMessage : safeFailureMessage(response.status),
    }
  }

  return {
    success: true,
    message: 'Request completed.',
    data: select(envelope.data),
  }
}

const selectUser = (value: unknown): AuthUser => {
  const user = requiredRecord(value, 'user')
  const role = user.role
  if (role !== 'user' && role !== 'admin') throw new Error('Invalid user role in API response')
  return {
    name: stringField(user, 'name'),
    role,
  }
}

const selectProfile = (value: unknown): ProfileData => {
  const profile = requiredRecord(value, 'profile')
  return {
    name: stringField(profile, 'name'),
    email: stringField(profile, 'email'),
    phone: typeof profile.phone === 'string' ? profile.phone : null,
  }
}

const selectAppointment = (record: JsonRecord): AppointmentData => {
  const appointment: AppointmentData = {
    id: numberField(record, 'id'),
    queue_number: numberField(record, 'queue_number'),
    service_name: stringField(record, 'service_name'),
    appointment_date: stringField(record, 'appointment_date'),
    appointment_time: stringField(record, 'appointment_time'),
    status: stringField(record, 'status'),
  }
  if (typeof record.user_name === 'string') appointment.user_name = record.user_name
  if (typeof record.estimated_end === 'string') appointment.estimated_end = record.estimated_end
  return appointment
}

const selectService = (record: JsonRecord): ServiceData => ({
  id: numberField(record, 'id'),
  name: stringField(record, 'name'),
  description: stringField(record, 'description'),
  duration: numberField(record, 'duration'),
  is_active: record.is_active === true || record.is_active === 1 || record.is_active === '1',
})

const selectSlot = (record: JsonRecord): SlotData => ({
  id: numberField(record, 'id'),
  service_id: numberField(record, 'service_id'),
  service_name: stringField(record, 'service_name'),
  slot_date: stringField(record, 'slot_date'),
  slot_time: stringField(record, 'slot_time'),
  capacity: numberField(record, 'capacity'),
  available_capacity: numberField(record, 'available_capacity'),
})

const selectId = (value: unknown, key: string): number =>
  numberField(requiredRecord(value, 'creation'), key)

const noData = (_value: unknown): null => null

// Authentication
export const login = (credentials: LoginCredentials) =>
  request('/auth/login', {
    method: 'POST',
    json: credentials,
  }, value => ({ user: selectUser(requiredRecord(value, 'login').user) }))

// Asks the API to delete the HttpOnly session cookie
export const logout = () =>
  request('/auth/logout', { method: 'POST' }, noData)

export const register = (userData: RegisterData) =>
  request('/auth/register', {
    method: 'POST',
    json: userData,
  }, noData)

// User
export const getProfile = () =>
  request('/users/profile', {}, selectProfile)

export const updateProfile = (data: ProfileUpdate) =>
  request('/users/profile', {
    method: 'PUT',
    json: data,
  }, selectProfile)

// Appointments
// The signed-in user's appointments; the server takes the user from the session cookie
export const getMyAppointments = () =>
  request('/appointments/mine', {}, value => recordList(value, selectAppointment))

export const createAppointment = (data: AppointmentCreate) =>
  request('/appointments', {
    method: 'POST',
    json: data,
  }, value => {
    const record = requiredRecord(value, 'appointment')
    return {
      appointment_id: numberField(record, 'appointment_id'),
      queue_number: numberField(record, 'queue_number'),
      appointment_date: stringField(record, 'appointment_date'),
      appointment_time: stringField(record, 'appointment_time'),
      estimated_end: stringField(record, 'estimated_end'),
    }
  })

export const updateAppointmentStatus = (id: number, status: string) =>
  request('/appointments', {
    method: 'PUT',
    json: { id, status },
  }, noData)

export const deleteAppointment = (id: number) =>
  request('/appointments', {
    method: 'DELETE',
    json: { id },
  }, noData)

export const getArchivedAppointments = () =>
  request('/appointments/archived', {}, value => recordList(value, selectAppointment))

// User cancels their own pending/confirmed appointment
export const cancelAppointment = (id: number) =>
  request('/appointments/cancel', {
    method: 'PUT',
    json: { id },
  }, noData)

export interface QueueStatusData {
  appointment_id: number
  slot_id: number
  queue_number: number
  status: string
  duration: number
  now_serving: number | null   // null = nobody is being served yet in this slot
  people_ahead: number
}

export const getQueueStatus = () =>
  request('/appointments/queue', {}, value =>
    recordList(value, (record): QueueStatusData => ({
      appointment_id: numberField(record, 'appointment_id'),
      slot_id: numberField(record, 'slot_id'),
      queue_number: numberField(record, 'queue_number'),
      status: stringField(record, 'status'),
      duration: numberField(record, 'duration'),
      now_serving: record.now_serving === null || record.now_serving === undefined
        ? null
        : numberField(record, 'now_serving'),
      people_ahead: numberField(record, 'people_ahead'),
    })))

export const changePassword = (
  data: { current_password: string; new_password: string },
) =>
  request('/users/password', {
    method: 'PUT',
    json: data,
  }, noData)

// Services
export const getServices = () =>
  request('/services', {}, value => recordList(value, selectService))

export const createService = (data: ServiceWrite) =>
  request('/services', {
    method: 'POST',
    json: data,
  }, value => ({ service_id: selectId(value, 'service_id') }))

export const updateService = (data: ServiceUpdate) =>
  request('/services', {
    method: 'PUT',
    json: data,
  }, noData)

// Slots
export const getSlots = () =>
  request('/slots', {}, value => recordList(value, selectSlot))

export const getAdminSlots = () =>
  request('/admin/slots', {}, value =>
    recordList(value, selectSlot))

export const createSlot = (data: SlotCreate) =>
  request('/slots', {
    method: 'POST',
    json: data,
  }, value => ({ slot_id: selectId(value, 'slot_id') }))

export const deleteService = (id: number) =>
  request('/services', {
    method: 'DELETE',
    json: { id },
  }, noData)

export const deleteSlot = (id: number) =>
  request('/slots', {
    method: 'DELETE',
    json: { id },
  }, noData)

// Admin
export const getAdminAppointments = () =>
  request('/admin/appointments', {}, value =>
    recordList(value, selectAppointment))

// Reports expose only aggregate fields used by reporting screens.
const selectReportRows = (value: unknown, allowedFields: string[]) =>
  recordList(value, record => Object.fromEntries(
    allowedFields.flatMap(key => {
      const field = record[key]
      return typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean'
        ? [[key, field]]
        : []
    }),
  ))

const reportUrl = (path: string, from?: string, to?: string) => {
  const params = new URLSearchParams()
  if (from) params.set('from', from)
  if (to) params.set('to', to)
  const query = params.toString()
  return `${path}${query ? `?${query}` : ''}`
}

export const getWaitTimeReport = (from?: string, to?: string) =>
  request(reportUrl('/reports/wait-time', from, to), {}, value => selectReportRows(value, [
    'date', 'service_name', 'average_wait_time', 'avg_wait_time',
    'wait_time', 'total_appointments', 'appointment_count',
  ]))

export const getServiceDemandReport = (from?: string, to?: string) =>
  request(reportUrl('/reports/service-demand', from, to), {}, value => selectReportRows(value, [
    'service_id', 'service_name', 'demand', 'total_appointments', 'appointment_count',
  ]))

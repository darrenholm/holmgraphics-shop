// src/lib/api/client.js
export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api';

async function request(path, options = {}) {
  const token = localStorage.getItem('hg_token');
  // Don't force Content-Type when the body is FormData — the browser must
  // be free to set `multipart/form-data; boundary=…` itself. Setting it
  // to application/json here breaks the server's body parser AND the
  // express.json() global middleware then tries to parse the multipart
  // body (which is why proof uploads were 500'ing with parse errors).
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers
  };
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  // A 401 normally means the session expired: clear it and bounce to /login.
  //
  // But a 401 from the sign-in call itself means the password was wrong, and
  // treating that as an expired session broke sign-in twice over — this
  // returned `undefined`, so the login page's `res.user` threw "Cannot read
  // properties of undefined", and then the redirect reloaded the page and
  // wiped that message before anyone could read it. Falling through instead
  // lets the throw below surface the API's own "Invalid email or password".
  const isSignInAttempt = path.startsWith('/auth/login');
  if (res.status === 401 && !isSignInAttempt) {
    localStorage.removeItem('hg_token');
    localStorage.removeItem('hg_user');
    // Already on the sign-in page: reloading it achieves nothing except
    // wiping whatever the person is halfway through typing. Any background
    // call that 401s here (the card reader, a poll) must fail quietly.
    try {
      if (window.location.pathname.replace(/\/$/, '') === '/login') {
        throw new Error('Not signed in');
      }
    } catch (e) {
      if (e.message === 'Not signed in') throw e;
    }
    // Carry where they were through the re-login. Sessions last 8h, so this
    // fires mid-shift on the counter tablet; without it staff land on the job
    // board and have to find their way back to /pos or the job they were
    // taking payment on. The login page only honours same-origin relative
    // paths, so this can't be turned into an open redirect.
    let next = '';
    try {
      const here = window.location.pathname + window.location.search;
      if (here && here !== '/login' && !here.startsWith('/login?')) {
        next = `?next=${encodeURIComponent(here)}`;
      }
    } catch { /* non-browser context */ }
    window.location.href = `/login${next}`;
    return;
  }
  // 204 No Content has no body — short-circuit so JSON.parse('') doesn't throw.
  if (res.status === 204) return null;
  const data = await res.json();
  // Different routes use different error-key conventions: `message` is
  // the older shape (auth/projects/clients), `error` is the newer one
  // (orders/uploads/upload-links). Honour both so callers don't have to
  // care which endpoint they hit.
  // status and data ride along so a caller can act on a specific refusal
  // (e.g. a 409 naming the existing row).
  if (!res.ok) {
    throw Object.assign(new Error(data.message || data.error || data.detail || `API error ${res.status}`),
      { status: res.status, data });
  }
  return data;
}

export const api = {
  // Auth
  login: (email, password) =>
    request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),

  // Projects (Jobs)
  getProjects: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/projects${qs ? '?' + qs : ''}`);
  },
  // Staff job-board stat strip: active pipeline count, quoted value, unpriced count.
  getProjectsSummary: () => request('/projects/summary'),

  // Half-finished election orders, for the person answering the phone. The
  // caller reads out a code, or gives their name if they have lost it.
  getElectionDrafts: (q = '') =>
    request(`/election/drafts${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  // Staff filling in the election form for a candidate: the basket goes onto
  // a job that already exists instead of a new one.
  addElectionItemsToJob: (jobId, body) =>
    request(`/election/jobs/${encodeURIComponent(jobId)}/items`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getProject: (id) => request(`/projects/${id}`),
  createProject: (data) =>
    request('/projects', { method: 'POST', body: JSON.stringify(data) }),
  updateProject: (id, data) =>
    request(`/projects/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  // Email a generated quote PDF to the customer server-side (via Resend).
  emailQuote: (id, payload) =>
    request(`/projects/${id}/email-quote`, { method: 'POST', body: JSON.stringify(payload) }),

  // Clients
  // Accepts either a plain search string (back-compat with existing call sites
  // that pass getClients('smith')) or an object { search, limit } for the
  // new clients list page that wants more than 50 rows.
  getClients: (opts = '') => {
    const params = {};
    if (typeof opts === 'string') {
      if (opts) params.search = opts;
    } else if (opts && typeof opts === 'object') {
      if (opts.search) params.search = opts.search;
      if (opts.limit)  params.limit  = opts.limit;
    }
    const qs = new URLSearchParams(params).toString();
    return request(`/clients${qs ? '?' + qs : ''}`);
  },
  getClient: (id) => request(`/clients/${id}`),
  createClient: (data) =>
    request('/clients', { method: 'POST', body: JSON.stringify(data) }),
  updateClient: (id, patch) =>
    request(`/clients/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),

  // ─── Addresses ────────────────────────────────────────────────────
  createClientAddress: (clientId, addr) =>
    request(`/clients/${clientId}/addresses`, {
      method: 'POST',
      body: JSON.stringify(addr)
    }),
  updateClientAddress: (addressId, patch) =>
    request(`/clients/addresses/${addressId}`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),
  deleteClientAddress: (addressId) =>
    request(`/clients/addresses/${addressId}`, { method: 'DELETE' }),

  // ─── Telephony (inbound call screen pop) ──────────────────────────
  // One client's pop card — jobs, recent quotes, unpaid total. Same shape
  // the SSE payload carries. Used when a staffer links a number to a
  // customer mid-call and the pop needs to become that customer's card.
  getTelephonyCard: (clientId) => request(`/telephony/card/${clientId}`),

  // ─── Phones ───────────────────────────────────────────────────────
  createClientPhone: (clientId, phone) =>
    request(`/clients/${clientId}/phones`, {
      method: 'POST',
      body: JSON.stringify(phone)
    }),
  updateClientPhone: (phoneId, patch) =>
    request(`/clients/phones/${phoneId}`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),
  deleteClientPhone: (phoneId) =>
    request(`/clients/phones/${phoneId}`, { method: 'DELETE' }),

  // Status
  getStatuses: () => request('/statuses'),
  updateStatus: (projectId, statusId, note) =>
    request(`/projects/${projectId}/status`, {
      method: 'POST',
      body: JSON.stringify({ statusId, note })
    }),
  // Email/text the client that their job is ready for pickup. Both channels
  // default on; the backend sends over whichever the client has on file and
  // returns a per-channel result. Backend: routes/projects.js.
  // "Same as last time": new job copied from this one (client, contact,
  // assignee, description, line items), status Ordered. Returns { id, items_copied }.
  // The art is copied separately by the page through the files bridge.
  reorderProject: (projectId) =>
    request(`/projects/${projectId}/reorder`, { method: 'POST', body: '{}' }),
  notifyProjectReady: (projectId, { email = true, sms = true } = {}) =>
    request(`/projects/${projectId}/notify-ready`, {
      method: 'POST',
      body: JSON.stringify({ email, sms }),
    }),
  // Email the employee assigned to the job a staff-composed message (pass
  // channel:'sms' to text instead, once SkySwitch outbound works). Backend
  // adds job #/title context + the job link. Backend: routes/projects.js.
  messageAssignedEmployee: (projectId, message) =>
    request(`/projects/${projectId}/message-employee`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  // Notes
  getNotes: (projectId) => request(`/projects/${projectId}/notes`),
  getAuditLog: (projectId) => request(`/projects/${projectId}/audit`),
  getPrintCosts: (projectId) => request(`/projects/${projectId}/print-costs`),
  addNote: (projectId, text) =>
    request(`/projects/${projectId}/notes`, {
      method: 'POST',
      body: JSON.stringify({ text })
    }),

  // Design Assistant (Claude chat on the job page). The browser keeps the
  // conversation and posts it back whole each turn; files go via the bridge.
  designAssistantStatus: () => request('/design-assistant/status'),
  designAssistantChat: (projectId, body) =>
    request(`/design-assistant/projects/${projectId}/chat`, {
      method: 'POST',
      body: JSON.stringify(body)
    }),

  // Customer ↔ staff chat (shared with the /portal/jobs/[id] page).
  getProjectMessages: (projectId) => request(`/projects/${projectId}/messages`),
  postProjectMessage: (projectId, body) =>
    request(`/projects/${projectId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ body })
    }),

  // Quote sheet — internal worksheet that builds rows at cost × markup,
  // optionally promoted into the customer-facing items table below.
  getQuoteSheet: (projectId) =>
    request(`/projects/${projectId}/quote-sheet`),
  addQuoteRow: (projectId, row) =>
    request(`/projects/${projectId}/quote-sheet`, {
      method: 'POST',
      body: JSON.stringify(row)
    }),
  updateQuoteRow: (projectId, rowId, patch) =>
    request(`/projects/${projectId}/quote-sheet/${rowId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    }),
  deleteQuoteRow: (projectId, rowId) =>
    request(`/projects/${projectId}/quote-sheet/${rowId}`, { method: 'DELETE' }),
  promoteQuoteSheet: (projectId) =>
    request(`/projects/${projectId}/quote-sheet/promote`, { method: 'POST' }),

  // SinaLite wholesale print — price lookups for the quote sheet
  sinaliteStatus: () => request('/sinalite/status'),
  sinaliteProducts: () => request('/sinalite/products'),
  sinaliteOptions: (productId) => request(`/sinalite/products/${productId}/options`),
  sinalitePrice: (productId, optionIds) =>
    request(`/sinalite/products/${productId}/price`, {
      method: 'POST',
      body: JSON.stringify({ optionIds })
    }),
  sinaliteShipping: (productId, optionIds, dest = {}) =>
    request(`/sinalite/products/${productId}/shipping`, {
      method: 'POST',
      body: JSON.stringify({ optionIds, ...dest })
    }),

  // Project proofs — staff side
  listProjectProofs: (projectId) =>
    request(`/projects/${projectId}/proofs`),
  // `file` may be one File or an array — several files are stacked into one
  // proof image server-side (PDFs are rasterized; vectors are never sent on).
  uploadProjectProof: async (projectId, { file, recipientEmail, approveStatusId, note }) => {
    const fd = new FormData();
    for (const f of Array.isArray(file) ? file : [file]) fd.append('file', f);
    if (recipientEmail)  fd.append('recipient_email', recipientEmail);
    if (approveStatusId) fd.append('approve_status_id', String(approveStatusId));
    if (note)            fd.append('note', note);
    return request(`/projects/${projectId}/proofs`, { method: 'POST', body: fd });
  },
  saveProofAnnotations: (projectId, proofId, annotations) =>
    request(`/projects/${projectId}/proofs/${proofId}/annotations`, {
      method: 'PATCH',
      body: JSON.stringify({ annotations }),
    }),
  // force: admins only — deletes a proof the customer has already answered.
  deleteProjectProof: (projectId, proofId, { force = false } = {}) =>
    request(`/projects/${projectId}/proofs/${proofId}${force ? '?force=1' : ''}`, { method: 'DELETE' }),
  // Act on a customer's emailed reply flagged on a waiting proof.
  // action: 'approve' | 'changes' | 'dismiss'
  recordProofEmailReply: (projectId, proofId, action) =>
    request(`/projects/${projectId}/proofs/${proofId}/email-reply`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  // ─── Scheduling system ─────────────────────────────────────────────
  // Resources (crews, machines, vehicles, facilities)
  listResources: (includeInactive = false) =>
    request(`/scheduling/resources${includeInactive ? '?include_inactive=true' : ''}`),
  createResource: (data) =>
    request(`/scheduling/resources`, { method: 'POST', body: JSON.stringify(data) }),
  updateResource: (id, patch) =>
    request(`/scheduling/resources/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  // Install calendar (Phase 1)
  listInstalls: ({ from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/installs${qs.toString() ? '?' + qs : ''}`);
  },
  listCalendarTasks: ({ from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/calendar-tasks${qs.toString() ? '?' + qs : ''}`);
  },
  listInstallsByProject: (projectId) =>
    request(`/scheduling/installs/by-project/${projectId}`),
  createInstall: (data) =>
    request(`/scheduling/installs`, { method: 'POST', body: JSON.stringify(data) }),
  updateInstall: (id, patch) =>
    request(`/scheduling/installs/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteInstall: (id) =>
    request(`/scheduling/installs/${id}`, { method: 'DELETE' }),

  // Job tasks (Phase 2)
  listJobTasks: (projectId) =>
    request(`/scheduling/job-tasks/${projectId}`),
  createJobTask: (data) =>
    request(`/scheduling/job-tasks`, { method: 'POST', body: JSON.stringify(data) }),
  updateJobTask: (id, patch) =>
    request(`/scheduling/job-tasks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteJobTask: (id) =>
    request(`/scheduling/job-tasks/${id}`, { method: 'DELETE' }),
  addJobTaskAssignee: (taskId, employeeId, role = 'assist') =>
    request(`/scheduling/job-tasks/${taskId}/assignees`, {
      method: 'POST',
      body: JSON.stringify({ employee_id: employeeId, role }),
    }),
  removeJobTaskAssignee: (taskId, employeeId) =>
    request(`/scheduling/job-tasks/${taskId}/assignees/${employeeId}`, { method: 'DELETE' }),

  // Templates (Phase 3)
  listTemplates: (includeInactive = false) =>
    request(`/scheduling/templates${includeInactive ? '?include_inactive=true' : ''}`),
  getTemplate: (id) =>
    request(`/scheduling/templates/${id}`),
  createTemplate: (data) =>
    request(`/scheduling/templates`, { method: 'POST', body: JSON.stringify(data) }),
  updateTemplate: (id, patch) =>
    request(`/scheduling/templates/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  addTemplateStep: (templateId, step) =>
    request(`/scheduling/templates/${templateId}/steps`, { method: 'POST', body: JSON.stringify(step) }),
  updateTemplateStep: (stepId, patch) =>
    request(`/scheduling/template-steps/${stepId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteTemplateStep: (stepId) =>
    request(`/scheduling/template-steps/${stepId}`, { method: 'DELETE' }),
  applyTemplate: ({ project_id, template_id, anchor, target_date }) =>
    request(`/scheduling/apply-template`, {
      method: 'POST',
      body: JSON.stringify({ project_id, template_id, anchor, target_date }),
    }),

  // Resource load (Phase 4)
  resourceLoad: ({ from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/resource-load${qs.toString() ? '?' + qs : ''}`);
  },
  // Job phases (event-driven checklist)
  listPhaseTemplates: () =>
    request(`/scheduling/phase-templates`),
  listJobPhases: (projectId) =>
    request(`/scheduling/phases/${projectId}`),
  applyPhaseTemplate: ({ project_id, template_id, force, start_first }) =>
    request(`/scheduling/phases/apply-template`, {
      method: 'POST',
      body: JSON.stringify({ project_id, template_id, force, start_first }),
    }),
  completePhase: (phaseId, nextExpectedDays) =>
    request(`/scheduling/phases/${phaseId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ next_expected_days: nextExpectedDays }),
    }),
  updatePhase: (id, patch) =>
    request(`/scheduling/phases/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  addPhase: (data) =>
    request(`/scheduling/phases`, { method: 'POST', body: JSON.stringify(data) }),
  deletePhase: (id) =>
    request(`/scheduling/phases/${id}`, { method: 'DELETE' }),
  listActivePhases: () =>
    request(`/scheduling/phases-active`),

  // Staff absences (days off, partial-day appointments)
  listAbsences: ({ from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/absences${qs.toString() ? '?' + qs : ''}`);
  },
  createAbsence: (data) =>
    request(`/scheduling/absences`, { method: 'POST', body: JSON.stringify(data) }),
  updateAbsence: (id, patch) =>
    request(`/scheduling/absences/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteAbsence: (id) =>
    request(`/scheduling/absences/${id}`, { method: 'DELETE' }),
  // Holidays
  listHolidays: ({ from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/holidays${qs.toString() ? '?' + qs : ''}`);
  },
  createHoliday: (data) =>
    request(`/scheduling/holidays`, { method: 'POST', body: JSON.stringify(data) }),
  deleteHoliday: (id) =>
    request(`/scheduling/holidays/${id}`, { method: 'DELETE' }),

  // ─── Inventory: media (Phase 1 — vinyl rolls) ─────────────────────
  listMediaProducts: (includeInactive = false) =>
    request(`/inventory/media/products${includeInactive ? '?include_inactive=true' : ''}`),
  getMediaProduct: (id) =>
    request(`/inventory/media/products/${id}`),
  createMediaProduct: (data) =>
    request(`/inventory/media/products`, { method: 'POST', body: JSON.stringify(data) }),
  updateMediaProduct: (id, patch) =>
    request(`/inventory/media/products/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  listMediaRolls: ({ product_id, include_retired } = {}) => {
    const qs = new URLSearchParams();
    if (product_id) qs.set('product_id', product_id);
    if (include_retired) qs.set('include_retired', 'true');
    return request(`/inventory/media/rolls${qs.toString() ? '?' + qs : ''}`);
  },
  createMediaRoll: (data) =>
    request(`/inventory/media/rolls`, { method: 'POST', body: JSON.stringify(data) }),
  updateMediaRoll: (id, patch) =>
    request(`/inventory/media/rolls/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  measureMediaRoll: (id, measured_dia_in, notes) =>
    request(`/inventory/media/rolls/${id}/measure`, {
      method: 'POST',
      body: JSON.stringify({ measured_dia_in, notes }),
    }),
  listMediaRollMeasurements: (id) =>
    request(`/inventory/media/rolls/${id}/measurements`),
  retireMediaRoll: (id) =>
    request(`/inventory/media/rolls/${id}`, { method: 'DELETE' }),

  listByResource: (resourceId, { from, to } = {}) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/scheduling/by-resource/${resourceId}${qs.toString() ? '?' + qs : ''}`);
  },

  // Items
  getItems: (projectId) => request(`/projects/${projectId}/items`),
  addItem: (projectId, item) =>
  request(`/projects/${projectId}/items`, {
    method: 'POST',
    body: JSON.stringify({
      description:  item.description,
      qty:          item.qty,
      price:        item.price,
      total:        item.total,
      qb_item_name: item.qb_item_name || null
    })
  }),
  updateItem: (projectId, itemId, item) =>
  request(`/projects/${projectId}/items/${itemId}`, {
    method: 'PUT',
    body: JSON.stringify({
      description:  item.description,
      qty:          item.qty,
      price:        item.price,
      total:        item.total,
      qb_item_name: item.qb_item_name || null
    })
  }),

  deleteItem: (projectId, itemId) =>
    request(`/projects/${projectId}/items/${itemId}`, { method: 'DELETE' }),
  // Measurements
  addMeasurement: (projectId, m) =>
    request(`/projects/${projectId}/measurements`, {
      method: 'POST',
      body: JSON.stringify({
        item:   m.item,
        width:  m.width,
        height: m.height,
        notes:  m.notes
      })
    }),
  updateMeasurement: (projectId, mId, m) =>
    request(`/projects/${projectId}/measurements/${mId}`, {
      method: 'PUT',
      body: JSON.stringify({
        item:   m.item,
        width:  m.width,
        height: m.height,
        notes:  m.notes
      })
    }),
  deleteMeasurement: (projectId, mId) =>
    request(`/projects/${projectId}/measurements/${mId}`, { method: 'DELETE' }),

  // Photos
  //
  // Photo objects from the API look like:
  //   { id, filename, category, show_in_gallery, uploaded, uploaded_by, url }
  // where `category` is one of: signs_led | vehicle_wraps | apparel | printing | other
  //
  getPhotos: (projectId) => request(`/projects/${projectId}/photos`),
  uploadPhotos: async (projectId, files, category) => {
    const token = localStorage.getItem('hg_token');
    const formData = new FormData();
    for (const file of files) formData.append('photos', file);
    if (category) formData.append('category', category);
    const res = await fetch(`${API_BASE}/projects/${projectId}/photos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message);
    return data;
  },
  // Accepts either a numeric photo id (preferred) or a legacy filename.
  deletePhoto: (projectId, idOrFilename) =>
    request(`/projects/${projectId}/photos/${encodeURIComponent(idOrFilename)}`, {
      method: 'DELETE'
    }),
  // Admin-only curation. Pass whichever fields you want to change.
  //   updatePhoto(42, 1234, { show_in_gallery: true, category: 'signs_led' })
  //   updatePhoto(42, 1234, { fb_post_enabled: true, fb_caption: '...' })
  updatePhoto: (projectId, photoId, patch) =>
    request(`/projects/${projectId}/photos/${photoId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    }),
  // Admin-only. Retry a Facebook post that previously failed for this photo.
  // ✨ Write caption on the Gallery page: Claude writes a caption from the photo
  // and job, saved as the photo's fb_caption. Returns { id, fb_caption }.
  writePhotoCaption: (projectId, photoId) =>
    request(`/projects/${projectId}/photos/${photoId}/caption`, { method: 'POST' }),
  fbRetryPhoto: (projectId, photoId) =>
    request(`/projects/${projectId}/photos/${photoId}/fb-retry`, {
      method: 'POST'
    }),
  // Public — no auth required.
  getGallery: (category) => {
    const qs = category ? `?category=${encodeURIComponent(category)}` : '';
    return request(`/projects/gallery${qs}`);
  },

  // Admin-only. Every photo in the system, with project description + client
  // name, for the bulk curation page. Pass { unpublished: true } to narrow to
  // photos not yet flagged show_in_gallery.
  getAllPhotos: ({ unpublished = false } = {}) => {
    const qs = unpublished ? '?unpublished=1' : '';
    return request(`/projects/photos/all${qs}`);
  },

  // Folder path
  updateFolderPath: (projectId, folder_path) =>
    request(`/projects/${projectId}/folder`, {
      method: 'PUT',
      body: JSON.stringify({ folder_path })
    }),

  // Client folder-override (files-bridge manual match).
  //   getFolderMappings() → [{ id, client_name, files_folder, effective_folder }...]
  //   setClientFolder(id, 'Huron Bay Coop') → save override
  //   setClientFolder(id, null)             → clear override (revert to auto)
  getFolderMappings: () => request('/clients/folder-mappings'),
  setClientFolder: (clientId, folder) =>
    request(`/clients/${clientId}/folder`, {
      method: 'PATCH',
      body: JSON.stringify({ folder })
    }),

  // LED signs for a client, each with its service_history[] array nested.
  // Used by the "LED Signs" tab on the job detail screen.
  getClientLedSigns: (clientId) => request(`/clients/${clientId}/led-signs`),

  // WiFi credentials for a client's site(s). Used by the "WiFi" tab.
  getClientWifi: (clientId) => request(`/clients/${clientId}/wifi`),

  // Modules inventory rows linked to this client's LED signs, each with
  // a `signs` array listing which of the client's signs share the module.
  // Used by the "Modules" tab on the job detail screen.
  getClientModules: (clientId) => request(`/clients/${clientId}/modules`),

  // ─── LED Signs — writes ──────────────────────────────────────────
  // All mounted under /api/clients/… because that's where the read
  // endpoint lives too. A bit of a grab-bag namespace but it keeps
  // client-scoped data in one router.
  createLedSign: (clientId, sign) =>
    request(`/clients/${clientId}/led-signs`, {
      method: 'POST',
      body: JSON.stringify(sign)
    }),
  updateLedSign: (signId, patch) =>
    request(`/clients/led-signs/${signId}`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),
  deleteLedSign: (signId) =>
    request(`/clients/led-signs/${signId}`, { method: 'DELETE' }),

  // Log a service call against a sign. Body: { issue, solution, serviced_by, service_date }
  logLedService: (signId, entry) =>
    request(`/clients/led-signs/${signId}/service`, {
      method: 'POST',
      body: JSON.stringify(entry)
    }),
  updateLedService: (serviceId, entry) =>
    request(`/clients/led-service/${serviceId}`, {
      method: 'PUT',
      body: JSON.stringify(entry)
    }),
  deleteLedService: (serviceId) =>
    request(`/clients/led-service/${serviceId}`, { method: 'DELETE' }),

  // Link (or unlink) a sign to a module inventory row.
  //   setSignModule(12, 3)    → link sign 12 to module 3
  //   setSignModule(12, null) → clear the link
  setSignModule: (signId, moduleId) =>
    request(`/clients/led-signs/${signId}/module`, {
      method: 'PATCH',
      body: JSON.stringify({ module_id: moduleId })
    }),

  // ─── WiFi — writes ───────────────────────────────────────────────
  createWifi: (clientId, entry) =>
    request(`/clients/${clientId}/wifi`, {
      method: 'POST',
      body: JSON.stringify(entry)
    }),
  updateWifi: (wifiId, entry) =>
    request(`/clients/wifi/${wifiId}`, {
      method: 'PUT',
      body: JSON.stringify(entry)
    }),
  deleteWifi: (wifiId) =>
    request(`/clients/wifi/${wifiId}`, { method: 'DELETE' }),

  // ─── Modules — writes + full list ────────────────────────────────
  // Full inventory — used by the sign→module picker. Returns every row
  // in modules, not just ones linked to a specific client.
  getAllModules: () => request('/clients/modules/all'),
  createModule: (mod) =>
    request('/clients/modules', {
      method: 'POST',
      body: JSON.stringify(mod)
    }),
  updateModule: (moduleId, patch) =>
    request(`/clients/modules/${moduleId}`, {
      method: 'PUT',
      body: JSON.stringify(patch)
    }),
  deleteModule: (moduleId) =>
    request(`/clients/modules/${moduleId}`, { method: 'DELETE' }),
  // Shop-wide shelf inventory for the /modules page: every part number
  // with a `signs` array (any client) it works in.
  getModuleInventory: () => request('/clients/modules/inventory'),
  // One part number + its signs — where a scanned module label lands.
  getModule: (moduleId) => request(`/clients/modules/${moduleId}`),
  // +1 / -1 on the shelf count (pulled for a repair, put back).
  adjustModuleCount: (moduleId, delta) =>
    request(`/clients/modules/${moduleId}/adjust`, {
      method: 'POST',
      body: JSON.stringify({ delta })
    }),
  // Every LED sign with its client name — sign picker on /modules.
  getAllLedSigns: () => request('/clients/led-signs/all'),
  // Read a module sticker from photo(s) (JPEG data URLs). Returns the
  // reading plus `matches` from the inventory; saves nothing.
  // Pass several data URLs for angles of the same sticker (max 3).
  scanModuleSticker: (photos) =>
    request('/clients/modules/scan', {
      method: 'POST',
      body: JSON.stringify({
        images: [].concat(photos).map((image) => ({ image, media_type: 'image/jpeg' }))
      })
    }),
  // Auth — change password
changePassword: (current_password, new_password) =>
  request('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ current_password, new_password })
  }),
  // Employees
  getEmployees: () => request('/employees'),

  // Project Types
  getProjectTypes: () => request('/project-types'),

  // ─── Catalog (public — no auth) ──────────────────────────────
  // Uses the same request() helper; token header will be ignored
  // server-side on these routes.
  getCatalogSearch: (params = {}) => {
    const clean = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
    );
    const qs = new URLSearchParams(clean).toString();
    return request(`/catalog/search${qs ? '?' + qs : ''}`);
  },
  getCatalogBrands: () => request('/catalog/brands'),
  getCatalogCategories: () => request('/catalog/categories'),
  getCatalogProduct: (supplier, style) =>
    request(`/catalog/${encodeURIComponent(supplier)}/${encodeURIComponent(style)}`),

  // Public client-upload portal: staff-side mint endpoint. The matching
  // public endpoints (GET /upload-links/:token, POST /:token/upload) are
  // hit directly from the public /upload/[token] page without auth, so
  // they don't have api-client wrappers.
  createUploadLink: (jobId, data) =>
    request(`/jobs/${jobId}/upload-links`, {
      method: 'POST',
      body:   JSON.stringify(data),
    }),

  // Office order entry (Phase O1+O2). Staff-side counterpart to the
  // public /shop/checkout flow. Body shape documented at the route
  // handler in routes/orders.js POST /office.
  createOfficeOrder: (data) =>
    request('/orders/office', {
      method: 'POST',
      body:   JSON.stringify(data),
    }),

  // Staff-side card tokenisation for office orders (mirrors the
  // customer-side /payment/tokenize). Body: { number, exp, cvc, zip, name }
  tokenizeCardStaff: (card) =>
    request('/payment/staff-tokenize', {
      method: 'POST',
      body:   JSON.stringify(card),
    }),

  // ─── Time tracking ─────────────────────────────────────────────────
  // Phase 1: clock in/out, list my entries, admin review/approve/export.
  // Schema in db/migrations/016_time_tracking.sql; routes in routes/time.js.
  // The DB enforces "one open entry per employee" so /clock-in returns 409
  // if you try to start a second one without closing the first.
  timeClockIn: (body = {}) =>
    request('/time/clock-in', { method: 'POST', body: JSON.stringify(body) }),
  timeClockOut: (body = {}) =>
    request('/time/clock-out', { method: 'POST', body: JSON.stringify(body) }),
  timeSwitchJob: (body) =>
    request('/time/switch-job', { method: 'POST', body: JSON.stringify(body) }),
  // Lightweight "am I clocked in right now?" — drives the UI button state.
  timeGetCurrent: () => request('/time/me/current'),
  // My entries in a date range. Both ?from and ?to are ISO timestamps.
  timeGetMine: (from, to) => {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to)   qs.set('to', to);
    return request(`/time/me${qs.toString() ? '?' + qs.toString() : ''}`);
  },
  // Admin: list all employees' entries.
  timeAdminList: ({ from, to, employee_id, status } = {}) => {
    const qs = new URLSearchParams();
    if (from)        qs.set('from', from);
    if (to)          qs.set('to', to);
    if (employee_id) qs.set('employee_id', employee_id);
    if (status)      qs.set('status', status);
    return request(`/time/admin${qs.toString() ? '?' + qs.toString() : ''}`);
  },
  // Admin: create a manual time entry (for backfilling forgotten punches).
  // Body: { employee_id, clock_in (ISO), clock_out (ISO),
  //         project_id?, notes?, status? }  ('closed' | 'approved')
  timeAdminCreate: (body) =>
    request('/time/admin', { method: 'POST', body: JSON.stringify(body) }),
  timeAdminEdit: (id, patch) =>
    request(`/time/admin/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  // Hard-delete an entry (blocked server-side if already synced to QBO).
  timeAdminDelete: (id) =>
    request(`/time/admin/${id}`, { method: 'DELETE' }),
  timeAdminApprove: (id) =>
    request(`/time/admin/${id}/approve`, { method: 'POST' }),
  timeAdminBulkApprove: (ids) =>
    request('/time/admin/bulk-approve', {
      method: 'POST',
      body:   JSON.stringify({ ids }),
    }),
  // CSV export. The endpoint requires Bearer auth, so we can't put the URL
  // in a plain <a href> — fetch the blob with the auth header and trigger
  // a download from a blob URL. Returns { filename, count } once the
  // browser's been handed the file.
  //
  // Two modes (mutually exclusive):
  //   { payPeriodId } — Phase 1.6 preferred path. Marks the pay_periods row
  //                     as exported on success.
  //   { from, to }    — Date-range fallback for ad-hoc exports.
  timeDownloadExport: async ({ payPeriodId, from, to, includeOpen = false, markExported = true } = {}) => {
    const token = localStorage.getItem('hg_token');
    const qs = new URLSearchParams();
    if (payPeriodId) qs.set('pay_period_id', payPeriodId);
    if (from)        qs.set('from', from);
    if (to)          qs.set('to', to);
    qs.set('include_open',  String(includeOpen));
    qs.set('mark_exported', String(markExported));
    const res = await fetch(`${API_BASE}/time/admin/export?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try { const j = await res.json(); if (j.message) msg = j.message; } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m  = cd.match(/filename="([^"]+)"/);
    const filename = m ? m[1] : 'timesheet.csv';
    const count = parseInt(res.headers.get('X-Exported-Count') || '0', 10);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { filename, count };
  },

  // ─── Pay periods (Phase 1.6) ───────────────────────────────────────
  // Backend in routes/pay-periods.js, mounted at /api/pay-periods.
  // Schema in db/migrations/017_pay_periods.sql.
  payPeriodsList: ({ status, from, to } = {}) => {
    const qs = new URLSearchParams();
    if (status) qs.set('status', status);
    if (from)   qs.set('from', from);
    if (to)     qs.set('to', to);
    return request(`/pay-periods${qs.toString() ? '?' + qs.toString() : ''}`);
  },
  // Lightweight "what period is today in?" — drives the export page's default.
  payPeriodCurrent: () => request('/pay-periods/current'),
  payPeriodGet: (id) => request(`/pay-periods/${id}`),
  // Generate the next N pay periods (default 2). Idempotent.
  payPeriodExtend: (n = 2) =>
    request('/pay-periods/admin/extend', {
      method: 'POST',
      body: JSON.stringify({ n }),
    }),
  payPeriodClose: (id) =>
    request(`/pay-periods/admin/${id}/close`, { method: 'POST' }),
  payPeriodReopen: (id) =>
    request(`/pay-periods/admin/${id}/reopen`, { method: 'POST' }),

  // ─── QBO integration ───────────────────────────────────────────────
  // Backend in routes/quickbooks.js (mounted at /api/quickbooks).
  // Used by /admin/qbo-employees for the mapping setup, and by the
  // (upcoming) Send-to-QuickBooks button on /admin/pay-periods.
  qboEmployeesList: () => request('/quickbooks/employees'),
  // Set or clear the QBO Employee link for one local employee.
  // Backend lives in routes/lookup.js (mounted at /api).
  employeeSetQboMapping: (id, qbo_employee_id) =>
    request(`/employees/${id}/qbo-mapping`, {
      method: 'PUT',
      body: JSON.stringify({ qbo_employee_id: qbo_employee_id || null }),
    }),
  // Full active-employee list (includes phone_number + phone_extension).
  // Backend in routes/lookup.js (mounted at /api). Used by /admin/staff.
  //
  // includeInactive pulls in retired staff as well, each row carrying an
  // `active` flag. Only /admin/staff wants that — an assignee dropdown must
  // never offer someone who has left, so everywhere else calls this bare.
  employeesList: ({ includeInactive = false } = {}) =>
    request(`/employees${includeInactive ? '?include_inactive=1' : ''}`),
  // Retire an employee who has left, or bring one back (admin only).
  //
  // Deliberately a flag, not a delete: it blocks their login, drops them out
  // of every assignee dropdown and off the install calendar, while their
  // timesheets, pay history and past jobs stay intact. Deactivating returns
  // { open_jobs, open_tasks } — work still pointed at them that wants
  // reassigning. Backend in routes/lookup.js.
  employeeSetActive: (id, active) =>
    request(`/employees/${id}/active`, {
      method: 'PUT',
      body: JSON.stringify({ active }),
    }),
  // Set an employee's email (job-page "Email assignee" messages), mobile
  // (job-assignment texts) + SkySwitch extension. Empty string clears a
  // field. Backend in routes/lookup.js.
  employeeSetContact: (id, { email, phone_number, phone_extension }) =>
    request(`/employees/${id}/contact`, {
      method: 'PUT',
      body: JSON.stringify({
        email: email ?? null,
        phone_number: phone_number ?? null,
        phone_extension: phone_extension ?? null,
      }),
    }),
  // Create a new employee (admin only). Login stays disabled until a
  // password is set; the row is immediately assignable + notifiable.
  employeeCreate: (payload) =>
    request('/employees', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // Driver's license image (admin only, PII — streamed through the API,
  // never a public URL). Upload expects an already-cropped image Blob.
  employeeLicenseUpload: (id, blob, filename = 'license.jpg') => {
    const fd = new FormData();
    fd.append('file', blob, filename);
    return request(`/employees/${id}/license`, { method: 'POST', body: fd });
  },
  employeeLicenseDelete: (id) =>
    request(`/employees/${id}/license`, { method: 'DELETE' }),
  // Returns a short-lived object URL for viewing; caller revokes it.
  employeeLicenseBlobUrl: async (id) => {
    const token = localStorage.getItem('hg_token');
    const res = await fetch(`${API_BASE}/employees/${id}/license`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      let msg = `API error ${res.status}`;
      try { const j = await res.json(); msg = j.message || j.error || msg; } catch { /* */ }
      throw new Error(msg);
    }
    return URL.createObjectURL(await res.blob());
  },
  // Push a pay period's time entries to QBO TimeActivity. Idempotent —
  // already-synced rows are skipped via qbo_time_activity_id. Returns
  // { synced, skipped_no_mapping, skipped_already_synced, errors[] }.
  qboSyncTimePeriod: (payPeriodId) =>
    request(`/quickbooks/sync-time-period/${payPeriodId}`, { method: 'POST' }),

  // ─── LED Modules (spec catalog for the quoting tool) ───────────────
  // Distinct from getAllModules() above — that endpoint is per-client
  // inventory counts. This one is the shared catalog of module *types*
  // (320x160 P8, 192x192 P10, etc.) consumed by /admin/led-quote.
  // Backend: routes/led-modules.js, schema: migration 019.
  getLedModules: ({ includeInactive = false } = {}) => {
    const qs = includeInactive ? '?include_inactive=1' : '';
    return request(`/led-modules${qs}`);
  },
  getLedModule: (id) => request(`/led-modules/${id}`),

  // Shop robot vacuum (Tuya). Backend: routes/vacuum.js.
  vacuumStatus:  () => request('/vacuum/status'),
  vacuumStart:   () => request('/vacuum/start', { method: 'POST' }),
  vacuumPause:   () => request('/vacuum/pause', { method: 'POST' }),
  vacuumDock:    () => request('/vacuum/dock', { method: 'POST' }),
  vacuumZone:    (key) => request(`/vacuum/zone/${encodeURIComponent(key)}`, { method: 'POST' }),
  vacuumSuction: (level) =>
    request('/vacuum/suction', { method: 'POST', body: JSON.stringify({ level }) }),
  createLedModule: (mod) =>
    request('/led-modules', { method: 'POST', body: JSON.stringify(mod) }),
  updateLedModule: (id, patch) =>
    request(`/led-modules/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  // Soft delete — flips is_active=false. Historic quote descriptions
  // that reference the module by id still resolve.
  deleteLedModule: (id) =>
    request(`/led-modules/${id}`, { method: 'DELETE' }),

  // ─── Gift & loyalty cards ──────────────────────────────────────────
  // Backend: routes/gift-cards.js, schema: migration 092. Amounts are
  // integers: cents for gift cards, points for loyalty cards. `q` is
  // whatever the USB RFID reader typed, or the code printed on the card.
  giftCardLookup: (q) => request(`/gift-cards/lookup?q=${encodeURIComponent(q)}`),
  giftCards: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/gift-cards${qs ? '?' + qs : ''}`);
  },
  giftCard: (id) => request(`/gift-cards/${id}`),
  giftCardBatch: (body) =>
    request('/gift-cards/batch', { method: 'POST', body: JSON.stringify(body) }),
  giftCardCreate: (body) =>
    request('/gift-cards', { method: 'POST', body: JSON.stringify(body) }),
  giftCardLink: (id, rfid) =>
    request(`/gift-cards/${id}/link`, { method: 'POST', body: JSON.stringify({ rfid }) }),
  giftCardIssue: (id, body) =>
    request(`/gift-cards/${id}/issue`, { method: 'POST', body: JSON.stringify(body) }),
  giftCardRedeem: (id, body) =>
    request(`/gift-cards/${id}/redeem`, { method: 'POST', body: JSON.stringify(body) }),
  giftCardAdjust: (id, body) =>
    request(`/gift-cards/${id}/adjust`, { method: 'POST', body: JSON.stringify(body) }),
  // Retry QuickBooks for a donated gift card's history line.
  giftCardResync: (id, txnId) =>
    request(`/gift-cards/${id}/transactions/${txnId}/resync`, { method: 'POST' }),
  giftCardVoid: (id, note) =>
    request(`/gift-cards/${id}/void`, { method: 'POST', body: JSON.stringify({ note }) }),

  // ─── Counter POS (Stripe Terminal) ─────────────────────────────────
  // Backend: routes/terminal.js, schema: migration 059. Every one of
  // these is staff-only; the tablet holds no Stripe key of its own.
  //
  // terminalConnectionToken() is called by the Stripe Terminal SDK's
  // token callback, NOT directly by page code. The capgo plugin's
  // built-in tokenProviderEndpoint would fetch it with an
  // unauthenticated POST, so the app fetches it here (with the staff
  // bearer token) and hands it to the SDK — see $lib/pos/terminal.js.
  terminalConfig: () => request('/terminal/config'),
  terminalConnectionToken: () =>
    request('/terminal/connection-token', { method: 'POST' }),

  // Creates — or reuses — the PaymentIntent for a counter sale. Reuse is
  // deliberate: after a declined tap, Stripe requires collecting against
  // the SAME PaymentIntent for Interac, and a fresh one per retry is how
  // a customer gets charged twice.
  terminalPaymentIntent: (body) =>
    request('/terminal/payment-intent', { method: 'POST', body: JSON.stringify(body) }),
  terminalCancelPaymentIntent: (piId) =>
    request(`/terminal/payment-intent/${piId}/cancel`, { method: 'POST' }),

  // What is actually outstanding on this job's QuickBooks invoice, for the
  // customer who walks in holding one. Answers { found: false } rather than
  // failing when QuickBooks is unreachable — never blocks taking a payment.
  terminalJobInvoice: (jobId) => request(`/terminal/job/${jobId}/invoice`),

  terminalPayments: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/terminal/payments${qs ? '?' + qs : ''}`);
  },
  terminalPayment: (id) => request(`/terminal/payments/${id}`),
  // Retry the QuickBooks write-back after a 429 storm or a missing
  // clearing account. Idempotent — a synced row is a no-op.
  terminalResync: (id) =>
    request(`/terminal/payments/${id}/resync`, { method: 'POST' }),

  // Cash / cheque at the counter: recorded and posted to QuickBooks
  // (Undeposited Funds). clientKey makes a retry return the same payment.
  terminalOfflinePayment: (body) =>
    request('/terminal/offline-payments', { method: 'POST', body: JSON.stringify(body) }),
  // Card not at the reader: channel 'phone' returns a client secret for the
  // Stripe card box; channel 'link' returns a /pay/<token> URL (emailed when
  // an email is given). Both post to QuickBooks via the Stripe webhook.
  terminalCardNotPresent: (body) =>
    request('/terminal/card-not-present', { method: 'POST', body: JSON.stringify(body) }),
  terminalOfflineResync: (id) =>
    request(`/terminal/offline-payments/${id}/resync`, { method: 'POST' }),

  // CREDIT refunds only. Interac is refused by this endpoint on purpose —
  // the network wants the original card back at the reader, so the tablet
  // does those itself through refundPayment() in $lib/pos/terminal.js.
  // Omit amountCents to refund whatever is left on the sale.
  terminalRefund: (id, amountCents = null) =>
    request(`/terminal/payments/${id}/refund`, {
      method: 'POST',
      body: JSON.stringify(amountCents == null ? {} : { amountCents }),
    }),
  terminalEmailRefundReceipt: (id, email, refundedCents) =>
    request(`/terminal/payments/${id}/email-refund-receipt`, {
      method: 'POST',
      body: JSON.stringify({ email, refundedCents }),
    }),
  // Run before the first live sale. Covers both halves: the Stripe account
  // (charges AND payouts enabled — they are separate flags, and a successful
  // sale only proves the first) and the QuickBooks accounts the write-back
  // needs. Every check that fails here would otherwise fail as a webhook with
  // a customer already charged, or as a payout that never arrives.
  terminalPreflight: () => request('/terminal/preflight'),

  // ─── WiFi readers (WisePOS E) ─────────────────────────────────────
  // Nothing here touches the Stripe SDK: the server tells the reader what to
  // collect and the reader does the rest, so these work from any browser in
  // the shop, not just the counter tablet.
  terminalReaders: () => request('/terminal/readers'),
  terminalReader: (id) => request(`/terminal/readers/${id}`),
  terminalRegisterReader: (registrationCode, label) =>
    request('/terminal/readers/register', {
      method: 'POST',
      body: JSON.stringify({ registrationCode, label }),
    }),
  // Hands a sale to the reader. Returns before the customer has tapped —
  // poll terminalReader() until action.status stops being in_progress.
  terminalReaderCollect: (readerId, paymentId) =>
    request(`/terminal/readers/${readerId}/collect`, {
      method: 'POST',
      body: JSON.stringify({ paymentId }),
    }),
  terminalReaderCancel: (readerId) =>
    request(`/terminal/readers/${readerId}/cancel`, { method: 'POST' }),
  // Rodeo Test Bed: put input screens (numbers, buttons) or a cart on the
  // reader. No payment is created. Poll terminalReader() for action.inputs.
  terminalReaderInputs: (readerId, inputs) =>
    request(`/terminal/readers/${readerId}/collect-inputs`, {
      method: 'POST',
      body: JSON.stringify({ inputs }),
    }),
  terminalReaderDisplay: (readerId, lineItems, total) =>
    request(`/terminal/readers/${readerId}/display`, {
      method: 'POST',
      body: JSON.stringify({ lineItems, total }),
    }),

  // ─── Rodeo tickets at the counter ──────────────────────────────────
  // Backend: routes/rodeo-tickets.js. Money to "Due to Holmdale Rodeo",
  // order made on the rodeo server. cart = { items, buyer } (rodeo shape).
  rodeoCatalog: () => request('/rodeo-tickets/catalog'),
  rodeoQuote: (cart) =>
    request('/rodeo-tickets/quote', { method: 'POST', body: JSON.stringify({ cart }) }),
  // Returns { id } of the terminal_payments row; then terminalReaderCollect.
  rodeoCard: (cart, amountCents) =>
    request('/rodeo-tickets/card', { method: 'POST', body: JSON.stringify({ cart, amountCents }) }),
  rodeoCash: (body) =>
    request('/rodeo-tickets/cash', { method: 'POST', body: JSON.stringify(body) }),
  rodeoIssue: (body) =>
    request('/rodeo-tickets/issue', { method: 'POST', body: JSON.stringify(body) }),

  // Pickup signatures on the WiFi reader's screen. Start one, then poll
  // pickupSignature(id) until status leaves 'pending'.
  pickupSignatures: (projectId) => request(`/pickup-signatures?projectId=${projectId}`),
  pickupSignatureStart: (projectId, readerId = null, note = '') =>
    request('/pickup-signatures', {
      method: 'POST',
      body: JSON.stringify({ projectId, readerId, note }),
    }),
  pickupSignature: (id) => request(`/pickup-signatures/${id}`),
  pickupSignatureCancel: (id) =>
    request(`/pickup-signatures/${id}/cancel`, { method: 'POST' }),

  // The card reader's diary — see $lib/pos/readerlog.js. Posting is
  // fire-and-forget; the server answers ok:false rather than an error status
  // so a logging failure can never surface at the counter.
  terminalReaderEvents: (events) =>
    request('/terminal/reader-events', { method: 'POST', body: JSON.stringify({ events }) }),
  terminalReaderLog: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/terminal/reader-events${qs ? '?' + qs : ''}`);
  },

  // ─── Accounts payable ────────────────────────────────────────────────
  // Supplier invoice + statement pipeline (routes/ap.js in the API repo).
  // Replaces forwarding bills to holmgraphics@qbodocs.com.
  apDocuments: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/ap/documents${qs ? '?' + qs : ''}`);
  },
  apDocument: (id) => request(`/ap/documents/${id}`),

  // FormData, not JSON — request() already knows to leave Content-Type
  // alone so the browser can set the multipart boundary.
  apUpload: (formData) =>
    request('/ap/documents', { method: 'POST', body: formData }),

  // Re-run extraction. Synchronous on the API side and takes tens of
  // seconds, so callers should show a spinner rather than assume it returns.
  apExtract: (id) => request(`/ap/documents/${id}/extract`, { method: 'POST' }),
  // For a file holding several invoices that was filed as one. Allowed on a
  // posted document, unlike apExtract.
  apRereadBundle: (id) => request(`/ap/documents/${id}/reread-as-bundle`, { method: 'POST' }),
  apPullInvoices: (id) => request(`/ap/documents/${id}/pull-invoices`, { method: 'POST' }),

  apUpdateDocument: (id, body) =>
    request(`/ap/documents/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  apVendorSearch: (q) => request(`/ap/vendors?q=${encodeURIComponent(q)}`),

  // The expense side of the chart of accounts, for coding lines.
  apAccounts: () => request('/ap/accounts'),
  apAssignVendor: (id, body) =>
    request(`/ap/documents/${id}/vendor`, { method: 'POST', body: JSON.stringify(body) }),

  apApprove: (id) => request(`/ap/documents/${id}/approve`, { method: 'POST' }),
  apReject:  (id, reason) =>
    request(`/ap/documents/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),

  // Admin-only on the API. Creates the QBO Bill and attaches the PDF.
  apPost: (id) => request(`/ap/documents/${id}/post`, { method: 'POST' }),

  // Suppliers paid by credit card post to the card as a Purchase, not a Bill.
  apCardAccounts: () => request('/ap/card-accounts'),
  apSetVendorPayment: (vendorQboId, body) =>
    request(`/ap/vendors/${encodeURIComponent(vendorQboId)}/payment`, { method: 'PUT', body: JSON.stringify(body) }),

  apStatements: () => request('/ap/statements'),
  apStatement:  (id) => request(`/ap/statements/${id}`),
  apReconcile:  (id) => request(`/ap/statements/${id}/reconcile`, { method: 'POST' }),
  // Finance charges: the preview says what would be posted, the post does it.
  apFinanceCharges:     (id) => request(`/ap/statements/${id}/finance-charge`),
  apPostFinanceCharges: (id) => request(`/ap/statements/${id}/finance-charge`, { method: 'POST' }),

  // Nametags (Seaory S25 CR80 cards) — staff side
  nametagsForClient:     (clientId) => request(`/nametags/clients/${clientId}`),
  nametagCreateTemplate: (clientId, body) =>
    request(`/nametags/clients/${clientId}/templates`, { method: 'POST', body: JSON.stringify(body) }),
  nametagUpdateTemplate: (id, body) =>
    request(`/nametags/templates/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  nametagOrdersForJob:   (projectId) => request(`/nametags/projects/${projectId}/orders`),
  nametagMarkPrinted:    (orderId, printed = true) =>
    request(`/nametags/orders/${orderId}/printed`, { method: 'POST', body: JSON.stringify({ printed }) }),
  nametagRefreshDesign:  (orderId) =>
    request(`/nametags/orders/${orderId}/refresh-design`, { method: 'POST', body: '{}' }),
};

// The source PDF is fetched with the auth header and shown in an <object>,
// so it needs a blob URL rather than a plain src — the API will not serve it
// to an unauthenticated iframe. Callers must revokeObjectURL when done.
export async function apDocumentFileUrl(id) {
  const res = await fetch(`${API_BASE}/ap/documents/${id}/file`, {
    headers: { Authorization: `Bearer ${localStorage.getItem('hg_token')}` },
  });
  if (!res.ok) throw new Error(`Could not load the file (${res.status})`);
  return URL.createObjectURL(await res.blob());
}

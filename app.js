let projects = JSON.parse(localStorage.getItem('cortexweb_projects') || 'null') || [];
let connections = JSON.parse(localStorage.getItem('cortexweb_connections') || 'null') || [];
let activity = JSON.parse(localStorage.getItem('cortexweb_activity') || 'null') || [];
let submissions = [];
let websiteDatabases = [];
let activeWorkspaceDatabase = null;
let activeWorkspaceTables = [];
let activeWorkspaceTable = null;
let activeWorkspaceRows = [];
let editingWorkspaceRowId = null;
let importAsNewWorkspaceTable = false;
let activeCustomSiteId = null;
let activeCustomTables = [];
let activeCustomTable = null;
let activeCustomTab = 'browse';
let editingCustomRowId = null;
let backendEnabled = false;
let csrfToken = null;
let backendUser = null;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
}
function safeUrl(value) {
  const candidate = String(value || '').trim();
  if (!candidate || candidate === '#') return '#';
  try {
    const url = new URL(candidate, location.href);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : '#';
  } catch {
    return '#';
  }
}
function safeMediaUrl(value) {
  const candidate = String(value || '').trim();
  if (candidate.startsWith('data:image/')) return candidate;
  return safeUrl(candidate);
}
function safeColor(value, fallback) {
  const candidate = String(value || '').trim();
  return /^(#[\da-f]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(candidate) ? candidate : fallback;
}
function safeFont(value) {
  return ['Manrope', 'Georgia', 'DM Mono', 'Verdana', 'Times New Roman'].includes(value) ? value : 'Manrope';
}
async function hashPassword(password) {
  if (!window.crypto?.subtle) return null;
  const bytes = new TextEncoder().encode(password);
  const digest = await window.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function apiRequest(path, options = {}) {
  if (!csrfToken && options.method && options.method !== 'GET') { const csrfResponse = await fetch('/api/csrf', { credentials: 'same-origin' }); if (!csrfResponse.ok) throw new Error('Backend unavailable.'); csrfToken = (await csrfResponse.json()).csrfToken; }
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
  if (csrfToken && options.method && options.method !== 'GET') headers['x-csrf-token'] = csrfToken;
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const payload = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error || 'Request failed.');
    error.status = response.status;
    error.code = payload?.code;
    throw error;
  }
  return payload;
}
function normalizedBuilderPages(project) {
  let pages = Array.isArray(project.builderPages) ? project.builderPages : [];
  if (!pages.length && Array.isArray(project.builderSections) && project.builderSections.length) pages = [{ name: 'Home', sections: project.builderSections }];
  pages = pages.filter((page) => page && typeof page === 'object' && !Array.isArray(page)).map((page, index) => ({
    name: typeof page.name === 'string' && page.name.trim() ? page.name : `Page ${index + 1}`,
    sections: Array.isArray(page.sections) ? page.sections : []
  }));
  return pages.length ? pages : [{ name: 'Home', sections: [] }];
}
function backendProject(project) {
  const content = project.content || {};
  const merged = { ...project, ...content };
  const builderPages = normalizedBuilderPages(merged);
  return { ...merged, builderPages, builderSections: builderPages[0].sections, status: project.status === 'Published' ? 'Live' : project.status === 'Archived' ? 'Archived' : 'In progress', updated: project.updated_at ? new Date(`${project.updated_at}Z`).toLocaleString() : 'Just now', initials: project.initials || project.client?.split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase(), color: project.color || 'purple', publishedUrl: project.slug ? `${location.origin}/site/${encodeURIComponent(project.slug)}` : project.publishedUrl };
}
function sanitizeStorageValue(value, maxImageLength = 140000) {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return value.length > maxImageLength ? '' : value;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeStorageValue(item, maxImageLength));
  if (value && typeof value === 'object') {
    const sanitized = {};
    Object.entries(value).forEach(([key, item]) => {
      if (key === 'image' || key === 'backgroundImage' || key === 'avatar') {
        sanitized[key] = typeof item === 'string' && item.startsWith('data:image/') ? (item.length > maxImageLength ? '' : item) : sanitizeStorageValue(item, maxImageLength);
        return;
      }
      sanitized[key] = sanitizeStorageValue(item, maxImageLength);
    });
    return sanitized;
  }
  return value;
}
function safeStorageSet(key, value) {
  const payload = JSON.stringify(value);
  try {
    localStorage.setItem(key, payload);
    return true;
  } catch (error) {
    const reduced = JSON.stringify(sanitizeStorageValue(value));
    try {
      localStorage.setItem(key, reduced);
      if (typeof showToast === 'function' && reduced.length < payload.length) {
        showToast('Large media was removed to stay within browser storage limits.');
      }
      return true;
    } catch {
      console.warn(`Unable to save ${key} to localStorage without exceeding quota.`);
      if (typeof showToast === 'function') {
        showToast('Browser storage is full. Remove large images or try a smaller website.');
      }
      return false;
    }
  }
}
const saveTimers = new Map();
const backendSavePromises = new Map();
const saveGenerations = new Map();
function projectSaveSnapshot(project) {
  return JSON.parse(JSON.stringify({
    id: project.id,
    name: project.name,
    client: project.client,
    type: project.type,
    brief: project.brief,
    builderPages: normalizedBuilderPages(project),
    builderTheme: project.builderTheme,
    builderAnimation: project.builderAnimation || 'auto',
    siteSettings: project.siteSettings
  }));
}
async function sendBackendSave(project, confirmEmptyContent = false, generation) {
  const payload = {
    name: project.name,
    client: project.client,
    type: project.type,
    brief: project.brief,
    content: { builderPages: project.builderPages, builderTheme: project.builderTheme, builderAnimation: project.builderAnimation || 'auto', siteSettings: project.siteSettings },
    ...(confirmEmptyContent ? { confirmEmptyContent: true } : {})
  };
  const previousSave = backendSavePromises.get(project.id) || Promise.resolve();
  const pendingSave = previousSave.catch(() => {}).then(async () => {
    if (generation !== undefined && generation !== saveGenerations.get(project.id)) return false;
    await apiRequest(`/api/projects/${project.id}`, { method: 'PUT', body: JSON.stringify(payload) });
    return true;
  });
  backendSavePromises.set(project.id, pendingSave);
  try {
    return await pendingSave;
  } finally {
    if (backendSavePromises.get(project.id) === pendingSave) backendSavePromises.delete(project.id);
  }
}
async function saveBackendProject(project, generation) {
  try {
    return await sendBackendSave(project, false, generation);
  } catch (error) {
    if (error.code !== 'EMPTY_CONTENT_REQUIRES_CONFIRMATION') throw error;
    const outcome = await CortexWebSaveRecovery.handleEmptySaveConfirmation({
      confirmReplacement: () => window.confirm('This editor is empty, but the server has a saved design. Replace that saved design with an empty website? Choose Cancel to keep the saved design and reload it.'),
      replaceWithEmpty: () => sendBackendSave(project, true, generation),
      reloadSavedProject: async () => {
        try {
          await reloadSavedProject(project.id);
        } catch (reloadError) {
          reloadError.recoveryFailure = true;
          throw reloadError;
        }
      }
    });
    return outcome === 'replaced';
  }
}
async function reloadSavedProject(projectId) {
  const timer = saveTimers.get(projectId);
  if (timer) clearTimeout(timer);
  saveTimers.delete(projectId);
  saveGenerations.set(projectId, (saveGenerations.get(projectId) || 0) + 1);
  while (backendSavePromises.has(projectId)) {
    await backendSavePromises.get(projectId).catch(() => {});
  }

  const currentProjectIsBeingEdited = String(activeProject?.id) === String(projectId);
  let pageIndex = activePageIndex;
  let pageName;
  if (currentProjectIsBeingEdited) pageName = activeProject.builderPages?.[activePageIndex]?.name;
  await CortexWebSaveRecovery.loadAndApplySavedProject(
    projectId,
    async () => (await apiRequest('/api/projects')).projects.map(backendProject),
    async (refreshedProject, refreshedProjects) => {
      projects = refreshedProjects;
      if (!currentProjectIsBeingEdited) return;

      activeProject = refreshedProject;
      const matchingPageIndex = pageName ? refreshedProject.builderPages.findIndex((page) => page.name === pageName) : -1;
      activePageIndex = matchingPageIndex >= 0
        ? matchingPageIndex
        : Math.min(pageIndex, refreshedProject.builderPages.length - 1);
      selectedSection = null;
      $('#inspectorForm').classList.remove('visible');
      $('#inspectorEmpty').style.display = 'block';
      $('#builderTitle').textContent = refreshedProject.name;
      $('#builderProjectLabel').textContent = refreshedProject.name;
      $('#builderTypeLabel').textContent = refreshedProject.type;
      $('#siteTitle').value = refreshedProject.siteSettings?.title || refreshedProject.name;
      $('#siteDescription').value = refreshedProject.siteSettings?.description || refreshedProject.brief || '';
      $('#siteAccent').value = refreshedProject.siteSettings?.accent || '#d8f36b';
      $('#siteAnimation').value = refreshedProject.builderAnimation || 'auto';
      $('#canvasSlug').textContent = refreshedProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'your-site';
      renderAll();
      renderPageTabs();
      renderCanvas();
    }
  );
  setSaveState('Saved');
}
function queueBackendSave() {
  if (!backendEnabled || !activeProject || document.body.classList.contains('public-mode')) return;
  const project = projectSaveSnapshot(activeProject);
  const generation = (saveGenerations.get(project.id) || 0) + 1;
  saveGenerations.set(project.id, generation);
  const existingTimer = saveTimers.get(project.id);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(async () => {
    if (saveTimers.get(project.id) !== timer || saveGenerations.get(project.id) !== generation) return;
    saveTimers.delete(project.id);
    if (activeProject?.id === project.id) setSaveState('Saving...');
    try {
      const saved = await saveBackendProject(project, generation);
      if (activeProject?.id === project.id) setSaveState(saved ? 'Saved' : 'Save protected');
    } catch (error) {
      console.error(error.recoveryFailure
        ? `[CortexWeb] Failed to reload project ${project.id} after rejecting an empty save.`
        : `[CortexWeb] Failed to save project ${project.id}.`, error);
      if (activeProject?.id === project.id) setSaveState(error.recoveryFailure ? 'Reload failed' : 'Save failed');
      showToast(`${error.recoveryFailure ? 'Could not reload the saved project' : 'Could not save this project'}: ${error.message}`);
    }
  }, 450);
  saveTimers.set(project.id, timer);
}
function setSaveState(value) { const state = $('.save-state'); if (state) state.textContent = `● ${value}`; }
function save() { if (document.body.classList.contains('public-mode')) return; if (!backendEnabled) { safeStorageSet('cortexweb_projects', projects); safeStorageSet('cortexweb_connections', connections); safeStorageSet('cortexweb_activity', activity); } queueBackendSave(); }
async function hydrateBackend() {
  let projectResult;
  try {
    projectResult = await apiRequest('/api/projects');
  } catch (error) {
    console.error('[CortexWeb] Failed to load projects from the backend.', error);
    throw error;
  }
  try {
    const loadedProjects = projectResult.projects.map(backendProject);
    const [activityResult, integrationsResult, submissionsResult] = await Promise.all([apiRequest('/api/activity'), apiRequest('/api/integrations'), apiRequest('/api/submissions')]);
    projects = loadedProjects;
    activity = activityResult.activity.map((item) => ({ icon: '•', title: item.action, detail: item.detail, time: item.created_at }));
    connections = integrationsResult.integrations.map((item) => ({ ...item, project: projects.find((project) => project.id === item.project_id)?.name || 'Project', status: item.status }));
    submissions = submissionsResult.submissions;
    renderAll();
  } catch (error) {
    console.error('[CortexWeb] Failed to hydrate workspace data.', error);
    throw error;
  }
}
function showToast(message) { $('#toastMessage').textContent = message; $('#toast').classList.add('show'); setTimeout(() => $('#toast').classList.remove('show'), 2600); }
function clearFieldErrors(form) { form?.querySelectorAll('.field-error').forEach((note) => note.remove()); form?.querySelectorAll('.input-error').forEach((field) => field.classList.remove('input-error')); }
function showFieldError(field, message) { if (!field) return; field.classList.add('input-error'); const note = document.createElement('p'); note.className = 'field-error'; note.textContent = message; field.insertAdjacentElement('afterend', note); }
const strengthInputSelector = '#registerForm input[name="password"], #passwordResetFields input[name="newPassword"], #changePasswordForm input[name="newPassword"]';
function passwordStrength(password) {
  if (!password) return { level: 'empty', label: 'Use at least 8 characters; add a mix for more strength.' };
  const variety = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^A-Za-z0-9]/.test(password)
  ].filter(Boolean).length;
  if (password.length >= 12 && variety >= 3) return { level: 'strong', label: 'Strong password' };
  if (password.length >= 8 && variety >= 2) return { level: 'medium', label: 'Medium password' };
  return { level: 'weak', label: 'Weak password' };
}
function attachPasswordStrength(input) {
  if (!input || input.dataset.strengthMonitor) return;
  input.dataset.strengthMonitor = 'true';
  const indicator = document.createElement('div');
  indicator.className = 'password-strength';
  indicator.dataset.strength = 'empty';
  indicator.innerHTML = '<div class="password-strength-feedback"><span class="password-strength-check" aria-hidden="true">✓</span><span class="password-strength-label" aria-live="polite">Use at least 8 characters; add a mix for more strength.</span></div>';
  const label = input.closest('label');
  if (label) label.insertAdjacentElement('afterend', indicator);
  else input.insertAdjacentElement('afterend', indicator);
  const check = indicator.querySelector('.password-strength-check');
  input.addEventListener('input', () => {
    const result = passwordStrength(input.value);
    indicator.dataset.strength = result.level;
    indicator.querySelector('.password-strength-label').textContent = result.label;
    if (result.level !== 'empty' && typeof check.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      check.animate(
        [{ opacity: 0, transform: 'scale(.55)' }, { opacity: 1, transform: 'scale(1)' }],
        { duration: 260, easing: 'cubic-bezier(.2,.8,.25,1)' }
      );
    }
  });
}
function setupPasswordStrength(root = document) {
  if (root.matches?.(strengthInputSelector)) attachPasswordStrength(root);
  root.querySelectorAll(strengthInputSelector).forEach(attachPasswordStrength);
}
function validateClientForm(form) { form.noValidate = true; clearFieldErrors(form); let valid = true; form.querySelectorAll('input, select, textarea').forEach((field) => { if (field.disabled) return; const value = String(field.value || '').trim(); const minimum = Number(field.dataset.minlength || 0); const maximum = Number(field.dataset.maxlength || 0); let message = ''; if (field.dataset.required === 'true' && !value) message = 'This field is required.'; else if (field.dataset.validation === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) message = 'Enter a valid email address.'; else if (minimum > 0 && value.length < minimum) message = `Enter at least ${minimum} characters.`; else if (maximum > 0 && value.length > maximum) message = `Use no more than ${maximum} characters.`; if (message) { valid = false; showFieldError(field, message); } }); return valid; }
function removeNativeValidation(root = document) { if (root.matches?.('form')) root.noValidate = true; root.querySelectorAll('form').forEach((form) => { form.noValidate = true; }); root.querySelectorAll('input, select, textarea').forEach((field) => { if (field.hasAttribute('required')) field.dataset.required = 'true'; if (field.hasAttribute('minlength')) field.dataset.minlength = field.getAttribute('minlength'); if (field.hasAttribute('maxlength')) field.dataset.maxlength = field.getAttribute('maxlength'); if (field.getAttribute('type') === 'email') { field.dataset.validation = 'email'; field.setAttribute('type', 'text'); } field.removeAttribute('required'); field.removeAttribute('minlength'); field.removeAttribute('maxlength'); }); }
function showFormError(form, message) { if (!form) return; let note = form.querySelector('.form-error'); if (!note) { note = document.createElement('p'); note.className = 'form-error'; form.appendChild(note); } note.textContent = message; note.hidden = false; }
function clearFormError(form) { const note = form?.querySelector('.form-error'); if (note) { note.textContent = ''; note.hidden = true; } }
removeNativeValidation();
setupPasswordStrength();
new MutationObserver((mutations) => mutations.forEach((mutation) => mutation.addedNodes.forEach((node) => { if (node.nodeType === Node.ELEMENT_NODE) { removeNativeValidation(node); setupPasswordStrength(node); } }))).observe(document.body, { childList: true, subtree: true });
document.addEventListener('submit', (event) => { const form = event.target; if (!(form instanceof HTMLFormElement)) return; if (!validateClientForm(form)) { event.preventDefault(); event.stopImmediatePropagation(); return; } if (form.id === 'registerForm' && form.elements.password?.value !== form.elements.confirmPassword?.value) { showFieldError(form.elements.confirmPassword, 'Passwords do not match.'); event.preventDefault(); event.stopImmediatePropagation(); } }, true);
function statusClass(status) { return status === 'Live' ? 'live' : status === 'Needs review' ? 'review' : 'in-progress'; }
function renderDashboardMetrics() {
  const cards = $$('.metric-grid .metric-card');
  const metrics = [
    { label: 'Projects', value: projects.length, note: 'In this workspace' },
    { label: 'Published sites', value: projects.filter((project) => project.status === 'Live').length, note: 'Available to visitors' },
    { label: 'New leads', value: submissions.length, note: 'Captured from site forms' },
    { label: 'Draft projects', value: projects.filter((project) => project.status !== 'Live' && project.status !== 'Archived').length, note: 'Ready for the next step' }
  ];
  cards.forEach((card, index) => {
    const metric = metrics[index];
    if (!metric) return;
    card.querySelector('.metric-label').textContent = metric.label;
    card.querySelector('strong').textContent = metric.value;
    card.querySelector('.metric-note').textContent = metric.note;
  });
  const today = new Date();
  const greeting = backendUser?.name || JSON.parse(localStorage.getItem('cortexweb_user') || '{}').name || 'there';
  $('.page-heading .eyebrow').textContent = today.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  $('.page-heading h1').innerHTML = `Good ${today.getHours() < 12 ? 'morning' : today.getHours() < 18 ? 'afternoon' : 'evening'}, ${escapeHtml(greeting.split(' ')[0])} <span class="wave">✦</span>`;
  const healthItems = $('.health-items');
  if (healthItems) healthItems.innerHTML = `<div><span class="health-icon">▣</span><span><strong>Workspace projects</strong><small>${projects.length} project${projects.length === 1 ? '' : 's'} saved to your account</small></span><b>${projects.length}</b></div><div><span class="health-icon">↗</span><span><strong>Published websites</strong><small>${projects.filter((project) => project.status === 'Live').length} currently public</small></span><b>${projects.filter((project) => project.status === 'Live').length}</b></div><div><span class="health-icon">✉</span><span><strong>Visitor inquiries</strong><small>${submissions.length} submission${submissions.length === 1 ? '' : 's'} received</small></span><b>${submissions.length}</b></div>`;
  $('.health-panel h2').textContent = 'Workspace snapshot';
  $('.health-panel .status-pill').textContent = backendEnabled ? '● Account synced' : '● Browser storage';
}
function renderProjects() {
  $('#projectCount').textContent = projects.length; $('#activeMetric').textContent = projects.filter((p) => p.status !== 'Live').length; $('#allProjectCount').textContent = projects.length;
  $('#projectRows').innerHTML = projects.slice(0, 3).map((p) => `<tr><td>${escapeHtml(p.name)}</td><td><span class="project-client"><span class="mini-avatar ${escapeHtml(p.color)}">${escapeHtml(p.initials)}</span>${escapeHtml(p.client)}</span></td><td><span class="status-pill ${statusClass(p.status)}">${escapeHtml(p.status)}</span></td><td>${escapeHtml(p.updated)}</td><td aria-label="Project actions">...</td></tr>`).join('');
  const query = ($('#projectSearch')?.value || '').toLowerCase();
  $('#projectCards').innerHTML = projects.filter((p) => `${p.name} ${p.client}`.toLowerCase().includes(query)).map((p) => `<article class="project-card"><div class="project-card-top"><span class="mini-avatar ${escapeHtml(p.color)}">${escapeHtml(p.initials)}</span><span class="status-pill ${statusClass(p.status)}">${escapeHtml(p.status)}</span></div><h3>${escapeHtml(p.name)}</h3><span class="client">${escapeHtml(p.client)} · ${escapeHtml(p.type)}</span><p class="card-brief">${escapeHtml(p.brief)}</p><div class="project-card-footer"><span>Updated ${escapeHtml(p.updated)}</span><button class="open-builder" data-project-id="${Number(p.id)}">Open builder →</button></div></article>`).join('');
  $$('.open-builder').forEach((button) => button.addEventListener('click', () => openBuilder(Number(button.dataset.projectId))));
}
function activityMarkup(items) { return items.map((a) => `<div class="activity-item"><span class="activity-dot">${escapeHtml(a.icon)}</span><div><strong>${escapeHtml(a.title)}</strong><p>${escapeHtml(a.detail)}</p><time>${escapeHtml(a.time)}</time></div></div>`).join(''); }
function renderActivity() { $('#activityFeed').innerHTML = activityMarkup(activity.slice(0, 4)); $('#fullActivityFeed').innerHTML = activityMarkup(activity); }
function setupLeadsView() {
  if ($('#leadsView')) return;
  const projectsLink = $('.nav-item[data-view="projects"]');
  projectsLink.insertAdjacentHTML('afterend', '<button class="nav-item" data-view="leads"><span class="nav-icon">✉</span>Leads</button>');
  const leadsLink = $('.nav-item[data-view="leads"]');
  leadsLink.addEventListener('click', () => { navigate('leads'); loadLeads(); });
  $('.main-content').insertAdjacentHTML('beforeend', '<section class="page-view leads-view" id="leadsView"><div class="page-heading"><div><p class="eyebrow">Workspace / Leads</p><h1>Leads inbox</h1><p class="heading-copy">Messages submitted through forms on your published websites.</p></div><div class="leads-actions"><button class="outline-button" id="leadsBack">← Builder</button><button class="outline-button" id="refreshLeads">↻ Refresh</button></div></div><div class="leads-toolbar"><span class="leads-count" id="leadsCount">0 submissions</span><label class="search-field">⌕ <input id="leadsSearch" type="search" placeholder="Search name, email, or project" /></label></div><div class="panel leads-panel"><div class="leads-table-wrap"><table id="leadsTable"><thead><tr><th>Contact</th><th>Website</th><th>Type</th><th>Message</th><th>Received</th></tr></thead><tbody id="leadsRows"></tbody></table></div><div class="empty-state leads-empty" id="leadsEmpty"><span>✉</span><h2>No submissions yet</h2><p>Publish a website with a contact form to collect visitor inquiries here.</p></div><p class="leads-error" id="leadsError" hidden></p></div></section>');
  $('#leadsBack').addEventListener('click', () => navigate('builder'));
  $('#refreshLeads').addEventListener('click', loadLeads);
  $('#leadsSearch').addEventListener('input', renderLeads);
}
function renderLeads() {
  if (!$('#leadsView')) return;
  const query = ($('#leadsSearch').value || '').trim().toLowerCase();
  const matches = submissions.filter((lead) => `${lead.name} ${lead.email} ${lead.project_name} ${lead.message} ${lead.form_type}`.toLowerCase().includes(query));
  $('#leadsCount').textContent = `${submissions.length} submission${submissions.length === 1 ? '' : 's'}`;
  $('#leadsRows').innerHTML = matches.map((lead) => {
    const received = new Date(`${lead.created_at.replace(' ', 'T')}Z`).toLocaleString();
    return `<tr><td><strong>${escapeHtml(lead.name)}</strong><a href="mailto:${escapeHtml(lead.email)}">${escapeHtml(lead.email)}</a></td><td>${escapeHtml(lead.project_name)}</td><td>${escapeHtml(lead.form_type)}</td><td class="lead-message">${escapeHtml(lead.message)}</td><td>${escapeHtml(received)}</td></tr>`;
  }).join('');
  const noResults = matches.length === 0;
  $('#leadsTable').hidden = noResults;
  $('#leadsEmpty').hidden = !noResults;
  $('#leadsEmpty h2').textContent = submissions.length && query ? 'No matching submissions' : 'No submissions yet';
  $('#leadsEmpty p').textContent = !backendEnabled ? 'Run CortexWeb through its Node server to store and manage visitor submissions.' : submissions.length && query ? 'Try a different name, email, website, or message.' : 'Publish a website with a contact form to collect visitor inquiries here.';
}
async function loadLeads() {
  if (!backendEnabled) { renderLeads(); return; }
  const button = $('#refreshLeads');
  const error = $('#leadsError');
  button.disabled = true;
  button.textContent = 'Loading...';
  error.hidden = true;
  try { const result = await apiRequest('/api/submissions'); submissions = result.submissions; renderLeads(); renderDashboardMetrics(); }
  catch (requestError) { error.textContent = requestError.message; error.hidden = false; }
  finally { button.disabled = false; button.textContent = '↻ Refresh'; }
}
function renderConnections() {
  $('#connectionMetric').textContent = websiteDatabases.length;
  $('#connectionSummary').textContent = `${websiteDatabases.length} MySQL database${websiteDatabases.length === 1 ? '' : 's'} configured.`;
  $('#connectionList').innerHTML = !backendEnabled
    ? '<p class="database-empty">Start the Node server and sign in to create a MySQL database.</p>'
    : websiteDatabases.length
      ? websiteDatabases.map((database) => `<button class="database-card open-workspace-database" data-database-id="${Number(database.id)}"><span class="db-icon">⌘</span><span><strong>${escapeHtml(database.name)}</strong><small>${escapeHtml(database.project_name)} · ${database.source === 'managed' ? 'CortexWeb hosted' : 'External MySQL'} · ${escapeHtml(database.schema_name)} @ ${escapeHtml(database.host)}</small></span><span class="database-open">Open tables →</span></button>`).join('')
      : '<p class="database-empty">No databases yet. Create a MySQL database to start adding tables.</p>';
  $$('.open-workspace-database').forEach((button) => button.addEventListener('click', () => openWorkspaceDatabase(Number(button.dataset.databaseId))));
}
async function loadWorkspaceDatabases() {
  if (!backendEnabled) { renderConnections(); return; }
  $('#connectionList').innerHTML = '<p class="database-empty">Loading MySQL databases…</p>';
  try {
    const result = await apiRequest('/api/data/databases');
    websiteDatabases = result.databases;
    renderConnections();
  } catch (error) {
    $('#connectionList').innerHTML = `<p class="database-empty">${escapeHtml(error.message)}</p>`;
  }
}
async function openWorkspaceDatabase(databaseId) {
  try {
    const selected = websiteDatabases.find((database) => Number(database.id) === databaseId);
    if (!selected) throw new Error('Database not found. Refresh the database list and try again.');
    const result = await apiRequest(`/api/data/databases/${databaseId}/tables`);
    activeWorkspaceDatabase = selected;
    activeCustomSiteId = Number(selected.project_id);
    $('#customDatabaseManager').hidden = false;
    $('#customDatabaseInfo').textContent = `${selected.project_name} · safe, row-based project tables`;
    await loadCustomDatabaseTables();
    activeWorkspaceTables = result.tables;
    activeWorkspaceTable = null;
    editingWorkspaceRowId = null;
    $('#databaseListPanel').hidden = true;
    $('#databaseWorkspace').hidden = false;
    $('#activeDatabaseName').textContent = selected.name;
    $('#activeDatabaseInfo').textContent = `${selected.project_name} · ${selected.source === 'managed' ? 'CortexWeb hosted' : 'External MySQL'} · ${selected.schema_name} on ${selected.host}`;
    $('#databaseTableDetail').hidden = true;
    $('#databaseTables').innerHTML = activeWorkspaceTables.length
      ? activeWorkspaceTables.map((table) => `<button class="outline-button database-table-button" data-table-id="${Number(table.id)}">${escapeHtml(table.table_name)}</button>`).join('')
      : '<p class="database-empty">No tables yet. Create a table, then add rows or import data.</p>';
    $$('.database-table-button').forEach((button) => button.addEventListener('click', () => openWorkspaceTable(Number(button.dataset.tableId))));
    if (activeWorkspaceTables.length) await openWorkspaceTable(Number(activeWorkspaceTables[0].id));
  } catch (error) {
    showToast(error.message);
  }
}
async function loadCustomDatabaseTables() {
  if (!activeCustomSiteId) return;
  try {
    const result = await apiRequest(`/api/sites/${activeCustomSiteId}/tables`);
    activeCustomTables = result.tables;
    $('#customDatabaseTables').innerHTML = activeCustomTables.length
      ? activeCustomTables.map((table) => `<button class="outline-button database-manager-table" data-custom-table-id="${Number(table.id)}">${escapeHtml(table.table_name)}</button>`).join('')
      : '<p class="database-empty">No project tables yet.</p>';
    $$('.database-manager-table').forEach((button) => button.addEventListener('click', () => openCustomDatabaseTable(Number(button.dataset.customTableId))));
    if (activeCustomTables.length) await openCustomDatabaseTable(Number(activeCustomTables[0].id));
    else {
      activeCustomTable = null;
      $('#customDatabaseRowsHead').innerHTML = '';
      $('#customDatabaseRowsBody').innerHTML = '<tr><td>Create a table to start adding rows.</td></tr>';
      $('#customDatabaseColumns').innerHTML = '';
    }
  } catch (error) {
    showToast(error.message);
  }
}

async function openCustomDatabaseTable(tableId) {
  const table = activeCustomTables.find((item) => Number(item.id) === tableId);
  if (!table) return;
  activeCustomTable = table;
  editingCustomRowId = null;
  $$('.database-manager-table').forEach((button) => button.classList.toggle('active', Number(button.dataset.customTableId) === tableId));
  await loadCustomDatabaseRows();
  renderCustomDatabaseStructure();
}

async function loadCustomDatabaseRows() {
  if (!activeCustomTable) return;
  try {
    const result = await apiRequest(`/api/sites/${activeCustomSiteId}/tables/${activeCustomTable.id}/rows?page=1&limit=100`);
    $('#customDatabaseRowsHead').innerHTML = `<tr><th>ID</th>${activeCustomTable.columns.map((column) => `<th>${escapeHtml(column.column_name)}</th>`).join('')}<th></th></tr>`;
    $('#customDatabaseRowsBody').innerHTML = result.rows.length
      ? result.rows.map((row) => `<tr><td>${Number(row.id)}</td>${activeCustomTable.columns.map((column) => `<td>${escapeHtml(row.row_data[column.column_name] ?? '')}</td>`).join('')}<td><button class="outline-button edit-custom-row" data-row-id="${Number(row.id)}">Edit</button> <button class="outline-button delete-custom-row" data-row-id="${Number(row.id)}">Delete</button></td></tr>`).join('')
      : `<tr><td colspan="${activeCustomTable.columns.length + 2}">No rows yet.</td></tr>`;
    $('#customDatabaseRowForm').innerHTML = `${activeCustomTable.columns.map((column) => {
      const type = column.data_type === 'NUMBER' ? 'number' : column.data_type === 'DATE' ? 'date' : column.data_type === 'IMAGE_URL' ? 'url' : 'text';
      return `<label>${escapeHtml(column.column_name)}<input name="${escapeHtml(column.column_name)}" type="${type}" ${column.is_required ? 'required' : ''} /></label>`;
    }).join('')}<button class="primary-button" type="submit">${editingCustomRowId ? 'Save changes' : '＋ Add row'}</button>`;
    $$('.edit-custom-row').forEach((button) => button.addEventListener('click', () => {
      const row = result.rows.find((item) => Number(item.id) === Number(button.dataset.rowId));
      if (!row) return;
      editingCustomRowId = Number(row.id);
      activeCustomTable.columns.forEach((column) => {
        const input = $('#customDatabaseRowForm').elements.namedItem(column.column_name);
        if (input) input.value = row.row_data[column.column_name] ?? '';
      });
      $('#customDatabaseRowForm button[type="submit"]').textContent = 'Save changes';
    }));
    $$('.delete-custom-row').forEach((button) => button.addEventListener('click', async () => {
      try {
        await apiRequest(`/api/sites/${activeCustomSiteId}/tables/${activeCustomTable.id}/rows/${Number(button.dataset.rowId)}`, { method: 'DELETE' });
        await loadCustomDatabaseRows();
        showToast('Row deleted.');
      } catch (error) { showToast(error.message); }
    }));
  } catch (error) {
    showToast(error.message);
  }
}

function renderCustomDatabaseStructure() {
  if (!activeCustomTable) return;
  $('#customDatabaseColumns').innerHTML = activeCustomTable.columns.map((column) => `
    <div class="database-structure-row">
      <strong>${escapeHtml(column.column_name)}</strong><span>${escapeHtml(column.data_type)}</span>
      <span>${column.is_required ? 'Required' : 'Optional'}</span>
      <button class="outline-button delete-custom-column" data-column-id="${Number(column.id)}">Delete</button>
    </div>`).join('');
  $$('.delete-custom-column').forEach((button) => button.addEventListener('click', async () => {
    try {
      await apiRequest(`/api/sites/${activeCustomSiteId}/tables/${activeCustomTable.id}/columns/${Number(button.dataset.columnId)}`, { method: 'DELETE' });
      await loadCustomDatabaseTables();
      showToast('Column deleted.');
    } catch (error) { showToast(error.message); }
  }));
}

async function openWorkspaceTable(tableId) {
  try {
    const result = await apiRequest(`/api/data/tables/${tableId}/rows`);
    activeWorkspaceTable = result.table;
    activeWorkspaceRows = result.rows;
    editingWorkspaceRowId = null;
    $('#databaseTableDetail').hidden = false;
    $('#activeTableName').textContent = activeWorkspaceTable.name;
    $('#activeTableSchema').textContent = `${activeWorkspaceTable.columns.map((column) => `${column.name} ${column.type}`).join(' · ')} · Showing latest 500 rows`;
    $('#databaseRowsHead').innerHTML = `<tr><th>ID</th>${activeWorkspaceTable.columns.map((column) => `<th>${escapeHtml(column.name)}</th>`).join('')}<th></th></tr>`;
    $('#databaseRowsBody').innerHTML = activeWorkspaceRows.length
      ? activeWorkspaceRows.map((row) => `<tr><td>${Number(row.id)}</td>${activeWorkspaceTable.columns.map((column) => `<td>${escapeHtml(row[column.name] ?? '')}</td>`).join('')}<td><button class="outline-button edit-data-row" data-row-id="${Number(row.id)}">Edit</button> <button class="outline-button delete-data-row" data-row-id="${Number(row.id)}">Delete</button></td></tr>`).join('')
      : `<tr><td colspan="${activeWorkspaceTable.columns.length + 2}">No rows yet. Add one or import JSON / SQL.</td></tr>`;
    $('#databaseRowForm').innerHTML = `${activeWorkspaceTable.columns.map((column) => {
      const inputType = column.type === 'INT' || column.type === 'DECIMAL' ? 'number' : column.type === 'DATE' ? 'date' : 'text';
      const extra = column.type === 'DECIMAL' ? ' step="0.01"' : column.type === 'INT' ? ' step="1"' : '';
      return `<label>${escapeHtml(column.name)} <small>${escapeHtml(column.type)}</small><input name="${escapeHtml(column.name)}" type="${inputType}"${extra} /></label>`;
    }).join('')}<button class="primary-button" type="submit">＋ Add row</button>`;
    $$('.edit-data-row').forEach((button) => button.addEventListener('click', () => {
      const row = activeWorkspaceRows.find((item) => Number(item.id) === Number(button.dataset.rowId));
      if (!row) return;
      editingWorkspaceRowId = Number(row.id);
      activeWorkspaceTable.columns.forEach((column) => { $('#databaseRowForm').elements.namedItem(column.name).value = row[column.name] ?? ''; });
      $('#databaseRowForm button[type="submit"]').textContent = 'Save changes';
      $('#databaseRowForm').insertAdjacentHTML('beforeend', '<button class="outline-button cancel-row-edit" type="button">Cancel</button>');
      $('.cancel-row-edit').addEventListener('click', () => openWorkspaceTable(tableId));
    }));
    $$('.delete-data-row').forEach((button) => button.addEventListener('click', async () => {
      try {
        await apiRequest(`/api/data/tables/${tableId}/rows/${Number(button.dataset.rowId)}`, { method: 'DELETE' });
        await openWorkspaceTable(tableId);
      } catch (error) { showToast(error.message); }
    }));
    $$('.database-table-button').forEach((button) => button.classList.toggle('active', Number(button.dataset.tableId) === tableId));
  } catch (error) {
    showToast(error.message);
  }
}
function renderAll() { renderProjects(); renderActivity(); renderConnections(); renderDashboardMetrics(); renderLeads(); }
function openModal(id) { $(id).classList.add('open'); }
function closeModal(id) { $(id).classList.remove('open'); }
function navigate(view) { if (document.body.classList.contains('user-mode') && !['builder', 'profile', 'leads', 'connections'].includes(view)) return; $$('.page-view').forEach((section) => section.classList.remove('active-view')); $(`#${view}View`).classList.add('active-view'); $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === view)); $('#breadcrumbCurrent').textContent = view.charAt(0).toUpperCase() + view.slice(1); $('#sidebar').classList.remove('open'); if (view === 'connections') { activeWorkspaceDatabase = null; $('#databaseListPanel').hidden = false; $('#databaseWorkspace').hidden = true; $('#customDatabaseManager').hidden = true; loadWorkspaceDatabases(); } }
$$('.nav-item, [data-view="projects"]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.view || 'projects')));
$('#menuToggle').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#connectionsBack').addEventListener('click', () => navigate('builder'));
$('#databaseBack').addEventListener('click', () => { activeWorkspaceDatabase = null; activeCustomSiteId = null; $('#databaseWorkspace').hidden = true; $('#customDatabaseManager').hidden = true; $('#databaseListPanel').hidden = false; });
$('#newUserTableButton').addEventListener('click', () => {
  $('#userTableForm').reset();
  clearFormError($('#userTableForm'));
  openModal('#userTableModal');
});
$$('[data-user-tab]').forEach((button) => button.addEventListener('click', () => {
  activeCustomTab = button.dataset.userTab;
  $$('[data-user-tab]').forEach((tab) => tab.classList.toggle('active', tab === button));
  $('#customDatabaseBrowse').hidden = activeCustomTab !== 'browse';
  $('#customDatabaseStructure').hidden = activeCustomTab !== 'structure';
}));
$('#newDataTableButton').addEventListener('click', () => { if (!activeWorkspaceDatabase) return; $('#dataTableForm').reset(); clearFormError($('#dataTableForm')); openModal('#dataTableModal'); });
function updateDatabaseSourceFields() {
  const external = $('#databaseSource').value === 'external';
  $('#externalConnectionFields').hidden = !external;
  $$('#externalConnectionFields input').forEach((input) => { input.required = external; });
  $('#connectionModalCopy').textContent = external
    ? 'Connect a public MySQL server with a trusted TLS certificate. Connection credentials are encrypted with the server key.'
    : 'CortexWeb creates an isolated MySQL database and dedicated credentials. Hosted database provisioning must be configured on the server.';
}
$('#databaseSource').addEventListener('change', updateDatabaseSourceFields);
$('#newConnectionButton').addEventListener('click', () => {
  if (!backendEnabled) { showToast('Sign in through the Node server to create a database.'); return; }
  $('#connectionProject').innerHTML = projects.map((project) => `<option value="${Number(project.id)}">${escapeHtml(project.name)}</option>`).join('');
  $('#connectionForm').reset();
  updateDatabaseSourceFields();
  $('#connectionForm [name="port"]').value = '3306';
  clearFormError($('#connectionForm'));
  openModal('#connectionModal');
});
$('#topNewProject').addEventListener('click', () => openModal('#projectModal')); $('#newProjectButton').addEventListener('click', () => openModal('#projectModal'));
$('#importTableButton').addEventListener('click', () => { importAsNewWorkspaceTable = true; $('#databaseImportFile').click(); });
$('#importDataButton').addEventListener('click', () => { importAsNewWorkspaceTable = false; $('#databaseImportFile').click(); });
$('#databaseImportFile').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file || (importAsNewWorkspaceTable ? !activeWorkspaceDatabase : !activeWorkspaceTable)) return;
  try {
    const text = await file.text();
    const isSql = file.name.toLowerCase().endsWith('.sql');
    if (importAsNewWorkspaceTable) {
      const payload = isSql ? { format: 'sql', sql: text } : { format: 'json', dump: JSON.parse(text) };
      const databaseId = Number(activeWorkspaceDatabase.id);
      const result = await apiRequest(`/api/data/databases/${databaseId}/import`, { method: 'POST', body: JSON.stringify(payload) });
      await openWorkspaceDatabase(databaseId);
      await openWorkspaceTable(Number(result.tableId));
      showToast(`Imported table ${result.tableName} with ${result.imported} rows.`);
    } else {
      const payload = isSql
        ? { format: 'sql', sql: text }
        : { format: 'json', rows: (() => { const imported = JSON.parse(text); return Array.isArray(imported) ? imported : imported.rows; })() };
      const tableId = Number(activeWorkspaceTable.id);
      const result = await apiRequest(`/api/data/tables/${tableId}/import`, { method: 'POST', body: JSON.stringify(payload) });
      await openWorkspaceTable(tableId);
      showToast(`Imported ${result.imported} rows.`);
    }
  } catch (error) {
    showToast(`Import failed: ${error.message}`);
  } finally {
    importAsNewWorkspaceTable = false;
    event.target.value = '';
  }
});
async function downloadTableExport(format) {
  if (!activeWorkspaceTable) return;
  try {
    const response = await fetch(`/api/data/tables/${Number(activeWorkspaceTable.id)}/export?format=${format}`, { credentials: 'same-origin' });
    if (!response.ok) {
      const result = await response.json();
      throw new Error(result.error || 'Export failed.');
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${activeWorkspaceTable.name}.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    showToast(`Export failed: ${error.message}`);
  }
}
$('#exportJsonButton').addEventListener('click', () => downloadTableExport('json'));
$('#exportSqlButton').addEventListener('click', () => downloadTableExport('sql'));
$('#databaseRowForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!activeWorkspaceTable) return;
  const values = Object.fromEntries([...new FormData(event.target)].map(([name, value]) => [name, value === '' ? null : value]));
  try {
    const wasEditing = Boolean(editingWorkspaceRowId);
    const rowUrl = `/api/data/tables/${Number(activeWorkspaceTable.id)}/rows${editingWorkspaceRowId ? `/${editingWorkspaceRowId}` : ''}`;
    await apiRequest(rowUrl, { method: editingWorkspaceRowId ? 'PUT' : 'POST', body: JSON.stringify({ values }) });
    editingWorkspaceRowId = null;
    await openWorkspaceTable(Number(activeWorkspaceTable.id));
    event.target.reset();
    showToast(wasEditing ? 'Row updated.' : 'Row added.');
  } catch (error) {
    showFormError(event.target, error.message);
  }
});
$$('[data-close]').forEach((button) => button.addEventListener('click', () => closeModal(`#${button.dataset.close}`)));
$$('.modal-backdrop').forEach((backdrop) => backdrop.addEventListener('click', (event) => { if (event.target === backdrop) backdrop.classList.remove('open'); }));
$('#projectForm').addEventListener('submit', async (event) => { event.preventDefault(); clearFormError(event.target); const data = Object.fromEntries(new FormData(event.target)); try { if (backendEnabled) { const result = await apiRequest('/api/projects', { method: 'POST', body: JSON.stringify(data) }); projects.unshift(backendProject(result.project)); await hydrateBackend(); } else { const initials = data.client.split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase(); projects.unshift({ id: Date.now(), name: data.name, client: data.client, type: data.type, status: 'In progress', initials, color: 'purple', updated: 'Just now', brief: data.brief }); activity.unshift({ icon: '▣', title: 'New project created', detail: `${data.name} · by Anand`, time: 'Just now' }); save(); renderAll(); } closeModal('#projectModal'); event.target.reset(); navigate('projects'); showToast('Project created successfully.'); } catch (error) { showFormError(event.target, error.message); } });
$('#connectionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearFormError(event.target);
  if (!backendEnabled) { showFormError(event.target, 'A server-backed account is required to create a MySQL database.'); return; }
  const data = Object.fromEntries(new FormData(event.target));
  data.projectId = Number(data.projectId);
  if (data.source === 'external') data.port = Number(data.port);
  else {
    for (const field of ['host', 'port', 'schemaName', 'username', 'password']) delete data[field];
  }
  try {
    await apiRequest('/api/data/databases', { method: 'POST', body: JSON.stringify(data) });
    closeModal('#connectionModal');
    event.target.reset();
    await loadWorkspaceDatabases();
    showToast(data.source === 'managed' ? 'CortexWeb-hosted MySQL database created.' : 'External MySQL database connected.');
  } catch (error) {
    showFormError(event.target, error.message);
  }
});
$('#userTableForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearFormError(event.target);
  if (!activeCustomSiteId) return;
  const form = Object.fromEntries(new FormData(event.target));
  let columns = [];
  try {
    if (String(form.columns || '').trim()) columns = JSON.parse(form.columns);
  } catch {
    showFormError(event.target, 'Initial columns must be valid JSON.');
    return;
  }
  try {
    await apiRequest(`/api/sites/${activeCustomSiteId}/tables`, {
      method: 'POST',
      body: JSON.stringify({ table_name: form.table_name, columns }),
    });
    closeModal('#userTableModal');
    await loadCustomDatabaseTables();
    showToast('Table created.');
  } catch (error) { showFormError(event.target, error.message); }
});

$('#customDatabaseRowForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!activeCustomTable) return;
  const values = Object.fromEntries([...new FormData(event.target)].map(([name, value]) => [name, value === '' ? null : value]));
  try {
    const rowUrl = `/api/sites/${activeCustomSiteId}/tables/${activeCustomTable.id}/rows${editingCustomRowId ? `/${editingCustomRowId}` : ''}`;
    await apiRequest(rowUrl, { method: editingCustomRowId ? 'PUT' : 'POST', body: JSON.stringify({ row_data: values }) });
    editingCustomRowId = null;
    await loadCustomDatabaseRows();
    showToast('Row saved.');
  } catch (error) { showFormError(event.target, error.message); }
});

$('#customDatabaseColumnForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearFormError(event.target);
  if (!activeCustomTable) return;
  const form = Object.fromEntries(new FormData(event.target));
  try {
    await apiRequest(`/api/sites/${activeCustomSiteId}/tables/${activeCustomTable.id}/columns`, {
      method: 'POST',
      body: JSON.stringify({
        column_name: form.column_name,
        data_type: form.data_type,
        is_required: form.is_required === 'on',
      }),
    });
    event.target.reset();
    await loadCustomDatabaseTables();
    showToast('Column added.');
  } catch (error) { showFormError(event.target, error.message); }
});

$('#dataTableForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  clearFormError(event.target);
  if (!activeWorkspaceDatabase) return;
  const form = Object.fromEntries(new FormData(event.target));
  let columns;
  try { columns = JSON.parse(form.columns); } catch { showFormError(event.target, 'Columns must be valid JSON.'); return; }
  try {
    await apiRequest(`/api/data/databases/${Number(activeWorkspaceDatabase.id)}/tables`, { method: 'POST', body: JSON.stringify({ name: form.name, columns }) });
    closeModal('#dataTableModal');
    await openWorkspaceDatabase(Number(activeWorkspaceDatabase.id));
    showToast('Table created.');
  } catch (error) {
    showFormError(event.target, error.message);
  }
});
$('#projectSearch').addEventListener('input', renderProjects); $('#clientToast').addEventListener('click', () => showToast('Client directory is ready for the next step.'));
setupLeadsView();
renderAll();
document.querySelector('.quote-panel small').textContent = 'CortexWeb field notes · 04';

const blockDefinitions = [
  { type: 'nav', icon: '≡', label: 'Navbar', order: 10, heading: 'Your brand, made clear.', description: 'A simple, focused way to help visitors find their way.', button: 'Explore' },
  { type: 'hero', icon: '✦', label: 'Hero section', order: 20, heading: 'Make a memorable first impression.', description: 'Tell people what you do and why it matters in one clear sentence.', button: 'Get started' },
  { type: 'text', icon: 'T', label: 'Text section', order: 30, heading: 'Share your story.', description: 'Explain what makes your business different with clear, flexible content.', button: '' },
  { type: 'image', icon: '▧', label: 'Image & video', order: 40, heading: 'Show, don’t just tell.', description: 'Add a visual moment that makes your page feel unmistakably yours.', button: 'View gallery' },
  { type: 'feature', icon: '▦', label: 'Feature cards', order: 50, heading: 'Everything your audience needs.', description: 'Showcase the important details with a flexible set of feature cards.', button: 'Learn more' },
  { type: 'button', icon: '↗', label: 'Call-to-action', order: 60, heading: 'Ready when you are.', description: 'Guide visitors toward the next step with a clear action.', button: 'Get started' },
  { type: 'pricing', icon: '₹', label: 'Pricing table', order: 70, heading: 'Simple plans that scale.', description: 'Make it easy for people to understand your offer and choose a plan.', button: 'Choose plan' },
  { type: 'testimonial', icon: '“', label: 'Testimonials', order: 80, heading: 'Loved by people like you.', description: '“CortexWeb helped us launch with confidence.” — A happy customer', button: '' },
  { type: 'faq', icon: '?', label: 'FAQ section', order: 90, heading: 'Frequently asked questions.', description: 'Answer the questions your visitors are already thinking about.', button: 'See all answers' },
  { type: 'form', icon: '▤', label: 'Contact form', order: 100, heading: 'Let’s make something useful.', description: 'Give visitors a simple way to reach you.', button: 'Send message' },
  { type: 'register', icon: '□', label: 'Register form', order: 110, heading: 'Create your account.', description: 'A clear signup experience for members, customers, or communities.', button: 'Create account' },
  { type: 'login', icon: '→', label: 'Login form', order: 120, heading: 'Welcome back.', description: 'Let returning users securely access their account.', button: 'Log in' },
  { type: 'gallery', icon: '▤', label: 'Gallery grid', order: 130, heading: 'A closer look.', description: 'Arrange images, work, or products in a responsive visual grid.', button: 'View more' },
  { type: 'product', icon: '◇', label: 'Product grid', order: 140, heading: 'Featured products.', description: 'Help visitors compare your products with clear descriptions, ratings, and prices.', button: 'Shop now' },
  { type: 'footer', icon: '⌄', label: 'Footer', order: 999, heading: 'Built with intention.', description: '© 2026 Your brand. All rights reserved.', button: '' }
];
const themeDefinitions = [
  { id: 'studio', name: 'Studio editorial', note: 'Portfolio & agency · 4 pages', swatch: '#172320', pages: [['Home', ['nav', 'hero', 'feature', 'testimonial', 'footer']], ['About', ['nav', 'text', 'image', 'footer']], ['Services', ['nav', 'feature', 'pricing', 'faq', 'footer']], ['Contact', ['nav', 'form', 'footer']]] },
  { id: 'commerce', name: 'Commerce bright', note: 'Store & products · 4 pages', swatch: '#d8f36b', pages: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Shop', ['nav', 'gallery', 'pricing', 'footer']], ['Product', ['nav', 'image', 'text', 'button', 'footer']], ['Account', ['nav', 'login', 'register', 'footer']]] },
  { id: 'saas', name: 'SaaS launch', note: 'Product & startup · 3 pages', swatch: '#dfeaff', pages: [['Home', ['nav', 'hero', 'feature', 'testimonial', 'footer']], ['Pricing', ['nav', 'pricing', 'faq', 'button', 'footer']], ['Login', ['nav', 'login', 'register', 'footer']]] },
  { id: 'community', name: 'Community warm', note: 'Membership & events · 4 pages', swatch: '#ffdcd3', pages: [['Home', ['nav', 'hero', 'text', 'footer']], ['Events', ['nav', 'gallery', 'feature', 'footer']], ['Members', ['nav', 'register', 'login', 'testimonial', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]] },
  { id: 'restaurant', name: 'Restaurant & cafe', note: 'Food, menus & bookings · 3 pages', swatch: '#f6d6a8', pages: [['Home', ['nav', 'hero', 'feature', 'button', 'footer']], ['Menu', ['nav', 'gallery', 'pricing', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]] },
  { id: 'creator', name: 'Creator portfolio', note: 'Personal brand & work · 3 pages', swatch: '#d9e7ff', pages: [['Home', ['nav', 'hero', 'gallery', 'footer']], ['Work', ['nav', 'image', 'feature', 'footer']], ['Contact', ['nav', 'testimonial', 'form', 'footer']]] },
  { id: 'course', name: 'Course launch', note: 'Education & cohorts · 4 pages', swatch: '#e5dcff', pages: [['Home', ['nav', 'hero', 'feature', 'testimonial', 'footer']], ['Curriculum', ['nav', 'text', 'faq', 'button', 'footer']], ['Pricing', ['nav', 'pricing', 'faq', 'footer']], ['Enroll', ['nav', 'register', 'form', 'footer']]] },
  { id: 'real-estate', name: 'Real estate', note: 'Property listings & agents · 4 pages', swatch: '#dcefe8', pages: [['Home', ['nav', 'hero', 'feature', 'button', 'footer']], ['Properties', ['nav', 'gallery', 'pricing', 'form', 'footer']], ['About', ['nav', 'text', 'testimonial', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]] },
  { id: 'fitness', name: 'Fitness studio', note: 'Classes, coaching & wellness · 3 pages', swatch: '#ffe0c7', pages: [['Home', ['nav', 'hero', 'feature', 'testimonial', 'footer']], ['Classes', ['nav', 'pricing', 'faq', 'footer']], ['Join us', ['nav', 'register', 'form', 'footer']]] },
  { id: 'events', name: 'Events & conference', note: 'Conferences, launches & tickets · 4 pages', swatch: '#dce2ff', pages: [['Home', ['nav', 'hero', 'button', 'footer']], ['Schedule', ['nav', 'feature', 'faq', 'footer']], ['Speakers', ['nav', 'gallery', 'testimonial', 'footer']], ['Register', ['nav', 'register', 'form', 'footer']]] }
];
const savedTemplates = JSON.parse(localStorage.getItem('cortexweb_custom_templates') || '[]');
themeDefinitions.push(...savedTemplates.filter((template) => template.id && template.name && Array.isArray(template.pages)));
const themeProfiles = {
  studio: { title: 'Atelier Studio', description: 'Independent design and digital direction for brands with something to say.', accent: '#d8f36b', hero: 'Design with a point of view.', heroDescription: 'A thoughtful creative partner for identities, websites, and digital experiences.' },
  commerce: { title: 'Good Things Market', description: 'Small-batch objects, considered materials, and everyday pieces worth keeping.', accent: '#d8f36b', hero: 'Objects for a life well lived.', heroDescription: 'Discover useful, beautiful goods made slowly and chosen carefully.' },
  saas: { title: 'Northstar', description: 'A calmer command center for teams building what comes next.', accent: '#a9c4ff', hero: 'Move your best work forward.', heroDescription: 'Plan clearly, collaborate quickly, and turn ambitious ideas into momentum.' },
  community: { title: 'Common Ground', description: 'A warm place for curious people to meet, learn, and make things together.', accent: '#ffad96', hero: 'There is room for everyone here.', heroDescription: 'Find your people, join the conversation, and make your next connection count.' },
  restaurant: { title: 'Juniper Table', description: 'Seasonal plates, open-fire cooking, and a table waiting for you.', accent: '#e6a355', hero: 'Come hungry. Leave happy.', heroDescription: 'A neighborhood kitchen serving generous food and good reasons to linger.' },
  creator: { title: 'Mira Rao', description: 'Writer, image-maker, and creative partner for meaningful ideas.', accent: '#8db5e8', hero: 'Stories that stay with you.', heroDescription: 'Selected work, honest notes, and a closer look at the process behind the work.' },
  course: { title: 'The Practice Room', description: 'Practical learning for people ready to make their next move.', accent: '#ad91e8', hero: 'Learn it. Use it. Make it yours.', heroDescription: 'A focused curriculum and a generous community to help you build with confidence.' },
  'real-estate': { title: 'Field & Form', description: 'Homes with character, guided by people who know the neighborhood.', accent: '#7cba9f', hero: 'Find a place to become.', heroDescription: 'Thoughtfully represented homes and a more personal way to move.' },
  fitness: { title: 'Form House', description: 'Strength, mobility, and steady progress in a studio built around you.', accent: '#ed9a67', hero: 'Feel stronger in your own body.', heroDescription: 'Small-group training and expert coaching for sustainable energy every day.' },
  events: { title: 'Signal / 26', description: 'Ideas, people, and the conversations shaping the next chapter.', accent: '#91a5ed', hero: 'The future is a conversation.', heroDescription: 'One focused day of talks, workshops, and useful collisions of perspective.' }
};
const themeVisuals = {
  studio: { text: '#25231f', surface: '#f4f1e9', accent: '#c7d66a', button: '#25231f', font: 'Georgia', align: 'left', motion: 'rise' },
  commerce: { text: '#34241c', surface: '#fff2df', accent: '#f08c62', button: '#34241c', font: 'Manrope', align: 'center', motion: 'pop' },
  saas: { text: '#17233d', surface: '#eaf0ff', accent: '#809ff1', button: '#28457f', font: 'Manrope', align: 'left', motion: 'slide' },
  community: { text: '#462c2b', surface: '#fff0e9', accent: '#ec9c84', button: '#75443d', font: 'Georgia', align: 'center', motion: 'float' },
  restaurant: { text: '#2d2118', surface: '#f4e8d8', accent: '#bd7539', button: '#56351f', font: 'Georgia', align: 'left', motion: 'reveal' },
  creator: { text: '#17233b', surface: '#eaf1ff', accent: '#658bd4', button: '#263e68', font: 'Verdana', align: 'left', motion: 'tilt' },
  course: { text: '#302545', surface: '#f0eaff', accent: '#a58bd5', button: '#493b67', font: 'Manrope', align: 'center', motion: 'rise' },
  'real-estate': { text: '#203b32', surface: '#e8f1eb', accent: '#6f9d83', button: '#294c3d', font: 'Georgia', align: 'left', motion: 'slide' },
  fitness: { text: '#27211d', surface: '#fff0e3', accent: '#e88951', button: '#27211d', font: 'Verdana', align: 'left', motion: 'pop' },
  events: { text: '#f7f8ff', surface: '#18213e', accent: '#8fa5ff', button: '#485bb2', font: 'DM Mono', align: 'center', motion: 'glow' }
};
const animationOptions = [
  ['auto', 'Use template animation'],
  ['rise', 'Fade up'],
  ['pop', 'Zoom in'],
  ['slide', 'Slide from left'],
  ['slide-right', 'Slide from right'],
  ['float', 'Float in'],
  ['reveal', 'Reveal wipe'],
  ['tilt', 'Tilt in'],
  ['glow', 'Glow in'],
  ['bounce', 'Bounce in'],
  ['flip', 'Flip in'],
  ['blur', 'Blur in'],
  ['rotate', 'Rotate in'],
  ['fade', 'Fade in']
];
const completePageSets = {
  studio: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Work', ['nav', 'gallery', 'image', 'footer']], ['Services', ['nav', 'feature', 'pricing', 'footer']], ['Journal', ['nav', 'text', 'testimonial', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]],
  commerce: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Shop', ['nav', 'product', 'footer']], ['Collections', ['nav', 'image', 'feature', 'footer']], ['About', ['nav', 'text', 'testimonial', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]],
  saas: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Product', ['nav', 'feature', 'image', 'footer']], ['Solutions', ['nav', 'feature', 'testimonial', 'footer']], ['Resources', ['nav', 'text', 'faq', 'footer']], ['Sign in', ['nav', 'login', 'register', 'footer']]],
  community: [['Home', ['nav', 'hero', 'text', 'footer']], ['Events', ['nav', 'gallery', 'feature', 'footer']], ['Members', ['nav', 'register', 'testimonial', 'footer']], ['Resources', ['nav', 'text', 'faq', 'footer']], ['Contact', ['nav', 'form', 'footer']]],
  restaurant: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Menu', ['nav', 'gallery', 'pricing', 'footer']], ['Specials', ['nav', 'image', 'feature', 'footer']], ['Our story', ['nav', 'text', 'testimonial', 'footer']], ['Contact', ['nav', 'form', 'faq', 'footer']]],
  creator: [['Home', ['nav', 'hero', 'gallery', 'footer']], ['Portfolio', ['nav', 'gallery', 'image', 'footer']], ['About', ['nav', 'text', 'testimonial', 'footer']], ['Process', ['nav', 'feature', 'faq', 'footer']], ['Contact', ['nav', 'form', 'footer']]],
  course: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Curriculum', ['nav', 'text', 'faq', 'footer']], ['Resources', ['nav', 'gallery', 'feature', 'footer']], ['Pricing', ['nav', 'pricing', 'testimonial', 'footer']], ['Enroll', ['nav', 'register', 'form', 'footer']]],
  'real-estate': [['Home', ['nav', 'hero', 'feature', 'footer']], ['Properties', ['nav', 'gallery', 'pricing', 'footer']], ['Neighborhoods', ['nav', 'image', 'text', 'footer']], ['Buying guide', ['nav', 'text', 'faq', 'footer']], ['Contact', ['nav', 'form', 'footer']]],
  fitness: [['Home', ['nav', 'hero', 'feature', 'footer']], ['Classes', ['nav', 'pricing', 'faq', 'footer']], ['Training', ['nav', 'image', 'feature', 'footer']], ['About', ['nav', 'text', 'testimonial', 'footer']], ['Join us', ['nav', 'register', 'form', 'footer']]],
  events: [['Home', ['nav', 'hero', 'button', 'footer']], ['Schedule', ['nav', 'feature', 'faq', 'footer']], ['Speakers', ['nav', 'gallery', 'testimonial', 'footer']], ['Resources', ['nav', 'text', 'image', 'footer']], ['Register', ['nav', 'register', 'form', 'footer']]]
};
Object.entries(completePageSets).forEach(([id, pages]) => { const theme = themeDefinitions.find((item) => item.id === id); if (theme) { theme.pages = pages; theme.note = theme.note.replace(/\d+ pages/, '5 pages'); } });
let activeProject = null;
let selectedSection = null;
let activePageIndex = 0;
function openBuilder(projectId) {
  activeProject = projects.find((project) => project.id === projectId) || projects[0];
  if (!activeProject) { showToast('Create a project before opening the builder.'); return; }
  activePageIndex = 0;
  selectedSection = null;
  activeProject.builderPages = normalizedBuilderPages(activeProject);
  activeProject.builderSections = activeProject.builderPages[0].sections;
  addProfilePage();
  addExportControls();
  addSiteSettings();
  addInspectorStyleControls();
  $('#builderTitle').textContent = activeProject.name;
  $('#builderProjectLabel').textContent = activeProject.name;
  $('#builderTypeLabel').textContent = activeProject.type;
  function addSiteSettings() {
    if ($('#siteSettings')) return;
    const animationSelect = animationOptions.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
    $('.builder-heading').insertAdjacentHTML('afterend', `<form id="siteSettings" class="site-settings"><strong>Site settings</strong><label>Site title<input id="siteTitle" maxlength="60" /></label><label>Site description<input id="siteDescription" maxlength="140" /></label><label>Brand color<input id="siteAccent" type="color" value="#d8f36b" /></label><label>Section animation<select id="siteAnimation">${animationSelect}</select></label><button class="outline-button" type="submit">Save site settings</button></form>`);
    $('#siteSettings').addEventListener('submit', (event) => { event.preventDefault(); activeProject.siteSettings = { title: $('#siteTitle').value.trim() || activeProject.name, description: $('#siteDescription').value.trim(), accent: $('#siteAccent').value }; save(); renderHostedPage(activePageIndex); showToast('Site settings saved.'); });
    $('#siteAnimation').addEventListener('change', () => {
      activeProject.builderAnimation = $('#siteAnimation').value;
      save();
      renderCanvas();
      if ($('#hostedModal').classList.contains('open')) renderHostedPage(activePageIndex);
      showToast('Animation updated.');
    });
  }
  function renderSiteSettings() {
    const settings = activeProject?.siteSettings || {};
    if (!$('#siteSettings')) return;
    $('#siteTitle').value = settings.title || activeProject.name;
    $('#siteDescription').value = settings.description || activeProject.brief || '';
    $('#siteAccent').value = settings.accent || '#d8f36b';
    $('#siteAnimation').value = activeProject.builderAnimation || 'auto';
  }
  $('#canvasSlug').textContent = activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'your-site';
  if (!$('#toggleLibrary')) { $('.builder-actions').insertAdjacentHTML('afterbegin', '<button class="outline-button" id="toggleLibrary">☷ Sections</button>'); $('#toggleLibrary').addEventListener('click', () => { $('.builder-layout').classList.toggle('library-collapsed'); $('#toggleLibrary').textContent = $('.builder-layout').classList.contains('library-collapsed') ? '☷ Show sections' : '☷ Sections'; }); }
  const saveState = $('.builder-actions .save-state'); if (saveState) $('.builder-actions').insertBefore(saveState, $('.builder-actions').firstElementChild);
  if (!$('#publishedLinkBar')) { $('.builder-heading').insertAdjacentHTML('afterend', '<div class="published-link-bar" id="publishedLinkBar"><span>● Published URL</span><a id="editorPublishedUrl" target="_blank" rel="noopener"></a><button class="outline-button" id="editorCopyLink">Copy link</button></div>'); $('#editorCopyLink').addEventListener('click', () => copyPublishedLink()); }
  if (activeProject.publishedUrl) { $('#publishedLinkBar').classList.add('visible'); $('#editorPublishedUrl').textContent = activeProject.publishedUrl; $('#editorPublishedUrl').href = activeProject.publishedUrl; }
  navigate('builder');
  renderBuilderBlocks();
    renderSiteSettings();
  renderPageTabs();
  renderCanvas();
}
function setupTemplateModal() {
  if ($('#templateModal')) return;
  $('.main-content').insertAdjacentHTML('beforeend', '<div class="template-modal" id="templateModal"><div class="template-window"><div class="template-window-head"><div><p class="eyebrow">CortexWeb library</p><h2>Inbuilt templates</h2><p>Choose a complete website, then edit every page and section.</p></div><button class="modal-close" id="closeTemplates">×</button></div><div class="template-tools" id="templateTools"><input id="templateSearch" placeholder="Search templates" /><div><input id="templateApiUrl" placeholder="Template API URL" /><button class="outline-button" id="addApiTemplate" type="button">＋ Add from API</button></div><small>Use a JSON template URL or upload a template file.</small></div><div class="template-gallery" id="templateGallery"></div></div></div>');
  $('#closeTemplates').addEventListener('click', () => $('#templateModal').classList.remove('open'));
  $('#templateSearch').addEventListener('input', renderBuilderBlocks);
}
function renderBuilderBlocks() {
  setupTemplateModal();
  if ($('#themeLibrary')) { $('#themeLibrary').style.display = 'none'; $('#themeLibrary').previousElementSibling.style.display = 'none'; }
  $('#addApiTemplate').onclick = addTemplateFromApi;
  const query = ($('#templateSearch').value || '').toLowerCase();
  $('#templateGallery').innerHTML = themeDefinitions.filter((theme) => `${theme.name} ${theme.note}`.toLowerCase().includes(query)).map((theme) => `<button class="theme-card ${activeProject.builderTheme === theme.id ? 'selected' : ''}" data-theme-id="${escapeHtml(theme.id)}"><span class="template-preview themed-page" data-theme="${escapeHtml(theme.id)}" style="--template-color:${safeColor(theme.swatch, '#dfeaff')}"><i></i><i></i><i></i><strong>${escapeHtml((themeProfiles[theme.id]?.title || theme.name).split(' ')[0])}</strong></span><span><strong>${escapeHtml(theme.name)}</strong><small>${escapeHtml(themeProfiles[theme.id]?.description || theme.note)}</small></span><b>Use</b></button>`).join('') || '<p class="template-empty">No templates found.</p>';
  $$('#templateGallery .theme-card').forEach((card) => card.addEventListener('click', () => { applyTheme(card.dataset.themeId); $('#templateModal').classList.remove('open'); }));
  $('#blockLibrary').innerHTML = blockDefinitions.map((block) => `<div class="library-block" draggable="true" data-block-type="${block.type}"><span class="block-icon">${block.icon}</span>${block.label}<span class="drag-grip">⠿</span></div>`).join('');
  $$('.library-block').forEach((block) => {
    block.addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', block.dataset.blockType));
    block.addEventListener('click', () => addSection(block.dataset.blockType));
  });
}
function addTemplateFromApi() {
  const url = $('#templateApiUrl').value.trim();
  if (!url) { showToast('Paste a template API URL first.'); return; }
  fetch(url).then((response) => { if (!response.ok) throw new Error('Request failed'); return response.json(); }).then((data) => {
    const incoming = Array.isArray(data) ? data : data.templates || [data];
    const valid = incoming.filter((template) => template.name && Array.isArray(template.pages) && template.pages.every((page) => Array.isArray(page) && page.length === 2 && Array.isArray(page[1]) && page[1].every((type) => blockDefinitions.some((block) => block.type === type)))).map((template, index) => ({ id: `api-${Date.now()}-${index}`, name: template.name, note: template.note || 'Custom template · API', swatch: template.swatch || '#dfeaff', pages: template.pages }));
    if (!valid.length) throw new Error('Invalid template format');
    themeDefinitions.push(...valid); localStorage.setItem('cortexweb_custom_templates', JSON.stringify([...savedTemplates, ...valid])); renderBuilderBlocks(); showToast(`${valid.length} template${valid.length === 1 ? '' : 's'} added.`);
  }).catch(() => showToast('Could not load templates. Check the URL and CORS settings.'));
}
function applyTheme(themeId) {
  const theme = themeDefinitions.find((item) => item.id === themeId);
  if (!theme || !activeProject) return;
  const profile = themeProfiles[themeId] || { title: theme.name, description: theme.note, accent: theme.swatch, hero: 'Make something people remember.', heroDescription: 'A flexible starting point for your next website.' };
  const visual = themeVisuals[themeId] || { text: '#172320', surface: '#f4f7f1', accent: profile.accent, button: '#172320', font: 'Manrope', align: 'left' };
  const byType = (type) => blockDefinitions.find((block) => block.type === type);
  activeProject.builderTheme = themeId;
  activeProject.builderAnimation = 'auto';
  if ($('#siteAnimation')) $('#siteAnimation').value = 'auto';
  activeProject.siteSettings = { title: profile.title, description: profile.description, accent: profile.accent };
  activeProject.builderPages = theme.pages.map(([name, types]) => ({ name, sections: types.map((type, index) => {
    const definition = byType(type);
    const isHero = type === 'hero';
    const isFooter = type === 'footer';
    const isNav = type === 'nav';
    const isEvents = themeId === 'events';
    return {
      type,
      order: definition.order,
      content: {
        heading: isHero ? profile.hero : definition.heading,
        description: isHero ? profile.heroDescription : definition.description,
        button: definition.button,
        navLinks: isNav ? ['Home', 'Products', 'Services', 'About', 'Contact'] : undefined,
        background: isFooter ? visual.text : isEvents && index % 2 ? '#202b4d' : isHero ? visual.surface : index % 2 ? '#ffffff' : visual.surface,
        textColor: isFooter || isEvents ? '#ffffff' : visual.text,
        buttonColor: visual.button,
        fontFamily: visual.font,
        textAlign: isHero ? visual.align : 'left',
      }
    };
  }) }));
  activeProject.builderSections = activeProject.builderPages[0].sections; activePageIndex = 0; selectedSection = null; $('#inspectorForm').classList.remove('visible'); $('#inspectorEmpty').style.display = 'block'; renderPageTabs(); renderCanvas(); showToast(`${theme.name} template applied with ${theme.pages.length} pages.`);
}
function ensurePages() {
  if (!activeProject) return;
  activeProject.builderPages = normalizedBuilderPages(activeProject);
  if (!Number.isInteger(activePageIndex) || activePageIndex < 0 || activePageIndex >= activeProject.builderPages.length) activePageIndex = 0;
  activeProject.builderSections = activeProject.builderPages[activePageIndex].sections;
}
function renderPageTabs() { ensurePages(); let tabs = $('#pageTabs'); if (!tabs) { $('.canvas-toolbar').insertAdjacentHTML('beforebegin', '<div id="pageTabs" class="page-tabs"></div>'); tabs = $('#pageTabs'); } tabs.innerHTML = `${activeProject.builderPages.map((page, index) => `<button class="page-tab ${index === activePageIndex ? 'active' : ''}" data-page-index="${index}" title="Double-click to rename">${page.name} <span class="rename-hint">✎</span></button>`).join('')}<button class="page-tab add-page" id="addPage">＋ Add page</button>`; $$('.page-tab[data-page-index]').forEach((tab) => { tab.addEventListener('click', () => { activePageIndex = Number(tab.dataset.pageIndex); ensurePages(); selectedSection = null; renderPageTabs(); renderCanvas(); }); tab.addEventListener('dblclick', (event) => { event.preventDefault(); renamePage(Number(tab.dataset.pageIndex)); }); }); $('#addPage').addEventListener('click', () => { const pageName = `Page ${activeProject.builderPages.length + 1}`; activeProject.builderPages.push({ name: pageName, sections: [] }); activePageIndex = activeProject.builderPages.length - 1; ensurePages(); renderPageTabs(); renderCanvas(); showToast(`${pageName} added.`); }); }
function renamePage(index) { const currentName = activeProject.builderPages[index].name; const nextName = window.prompt('Enter a name for this page', currentName); if (!nextName || !nextName.trim()) return; activeProject.builderPages[index].name = nextName.trim().slice(0, 32); save(); renderPageTabs(); showToast('Page name updated.'); }
function addTimesNewRomanOption() {
  const fontSelect = $('#editFontFamily');
  if (fontSelect && !fontSelect.querySelector('option[value="Times New Roman"]')) fontSelect.insertAdjacentHTML('beforeend', '<option value="Times New Roman">Times New Roman</option>');
}
function addJustifyOption() {
  const alignSelect = $('#editTextAlign');
  if (alignSelect && !alignSelect.querySelector('option[value="justify"]')) alignSelect.insertAdjacentHTML('beforeend', '<option value="justify">Justify</option>');
}
function moveApplyButtonToEnd() {
  const form = $('#inspectorForm');
  const applyButton = form?.querySelector('button[type="submit"]');
  if (form && applyButton) form.appendChild(applyButton);
}
function sectionMarkup(section, index) {
  const definition = blockDefinitions.find((block) => block.type === section.type) || blockDefinitions[1];
  const content = section.content || definition;
  const textAlignments = ['left', 'center', 'right', 'justify'];
  const imageAlignments = ['left', 'center', 'right'];
  const textAlign = textAlignments.includes(content.textAlign) ? content.textAlign : 'left';
  const imageAlign = imageAlignments.includes(content.imageAlign) ? content.imageAlign : 'left';
  const imageWidth = Math.min(100, Math.max(25, Number(content.imageWidth) || 100));
  const imageStyle = `max-width:${imageWidth}%;margin-left:${imageAlign === 'center' ? 'auto' : '0'};margin-right:${imageAlign === 'right' ? '0' : imageAlign === 'center' ? 'auto' : 'auto'};`;
  const backgroundImage = safeMediaUrl(content.backgroundImage);
  const imageUrl = safeMediaUrl(content.image);
  const style = `background-color:${safeColor(content.background, '#ffffff')};color:${safeColor(content.textColor, '#172320')};font-family:${safeFont(content.fontFamily)},sans-serif;font-size:${Math.min(40, Math.max(10, Number(content.fontSize) || 14))}px;text-align:${textAlign};${backgroundImage !== '#' ? `background-image:linear-gradient(90deg,rgba(255,255,255,.9),rgba(255,255,255,.55)),url(${backgroundImage});background-size:cover;background-position:center;` : ''}`;
  const navLinks = section.type === 'nav' ? `<nav class="section-nav-links">${(content.navLinks || ['Home', 'Products', 'Services', 'About', 'Contact']).map((link) => `<a href="#${escapeHtml(String(link).toLowerCase().replace(/[^a-z0-9]+/g, '-'))}" data-nav-link>${escapeHtml(link)}</a>`).join('')}</nav>` : '';
  const button = content.button ? `<a class="canvas-button" style="background-color:${safeColor(content.buttonColor, '#172320')}" href="${escapeHtml(safeUrl(content.link))}" ${content.link ? 'target="_blank" rel="noopener"' : ''}>${escapeHtml(content.button)} →</a>` : '';
  const features = section.type === 'feature' ? '<div class="section-feature"><div class="feature-box"><strong>Simple setup</strong><p>Everything in one place.</p></div><div class="feature-box"><strong>Made for you</strong><p>Flexible and easy to edit.</p></div><div class="feature-box"><strong>Ready to grow</strong><p>Built for what is next.</p></div></div>' : '';
  const formTypes = ['form', 'register', 'login'];
  const form = formTypes.includes(section.type) ? `<form class="ready-form" data-form-type="${section.type}">${section.type !== 'login' ? '<input data-required="true" data-minlength="2" data-maxlength="80" name="name" placeholder="Your name" />' : ''}<input data-required="true" data-validation="email" data-maxlength="160" name="email" type="text" placeholder="Email address" /><textarea data-required="true" data-minlength="5" data-maxlength="2000" name="message" placeholder="${section.type === 'form' ? 'How can we help?' : 'Tell us what you need'}"></textarea><button class="canvas-button" type="submit">${escapeHtml(content.button || 'Submit')} →</button></form>` : '';
  const image = imageUrl !== '#' ? `<img class="uploaded-section-image" style="${imageStyle}" src="${escapeHtml(imageUrl)}" alt="Section visual" />` : '';
  const pricing = section.type === 'pricing' ? '<div class="price-cards"><div><small>Starter</small><strong>₹999</strong><span>per month</span></div><div><small>Growth</small><strong>₹2,499</strong><span>per month</span></div></div>' : '';
  const productItems = section.type === 'product' ? (content.products || defaultProducts()).map((product, productIndex) => `<div class="product-card"><div class="product-card-image"><span>${productIndex + 1}</span></div><div class="product-card-body"><div class="product-rating" aria-label="${escapeHtml(product.rating)} out of 5 stars">★★★★★ <b>${escapeHtml(product.rating)}</b></div><h3>${escapeHtml(product.name)}</h3><p>${escapeHtml(product.description)}</p><strong class="product-price">${escapeHtml(product.price)}</strong></div></div>`).join('') : '';
  const products = section.type === 'product' ? `<div class="product-grid">${productItems}</div>${document.body.classList.contains('user-mode') ? '<button class="add-product" type="button">＋ Add product</button>' : ''}` : '';
  const faq = section.type === 'faq' ? '<div class="faq-lines"><span>What does this include? <b>＋</b></span><span>Can I change my plan? <b>＋</b></span></div>' : '';
  const imageClass = ['image', 'gallery'].includes(section.type) && !content.image ? ' without-image' : '';
  const selectedMotion = activeProject?.builderAnimation || 'auto';
  const motion = selectedMotion === 'auto' ? themeVisuals[activeProject?.builderTheme]?.motion || 'rise' : animationOptions.some(([value]) => value === selectedMotion) ? selectedMotion : 'rise';
  return `<article class="canvas-section section-${escapeHtml(section.type)}${imageClass} ${selectedSection === index ? 'selected' : ''}" draggable="true" style="${style}" data-motion="${motion}" data-section-index="${index}"><div class="section-controls"><button class="move-section" type="button" data-move="top" title="Move to top">⇈</button><button class="move-section" type="button" data-move="up" title="Move up">↑</button><button class="move-section" type="button" data-move="down" title="Move down">↓</button><button class="move-section" type="button" data-move="bottom" title="Move to bottom">⇊</button><button class="remove-section" type="button" title="Remove section" aria-label="Remove ${escapeHtml(definition.label)}">×</button></div>${image}<h2>${escapeHtml(content.heading)}</h2><p>${escapeHtml(content.description)}</p>${navLinks}${features}${pricing}${products}${faq}${form}${!formTypes.includes(section.type) && !['feature', 'pricing', 'faq', 'image', 'gallery', 'nav', 'product'].includes(section.type) ? button : ''}</article>`;
}
function addInspectorStyleControls() {
  if ($('#sectionStyleControls')) return;
  $('#inspectorForm').insertAdjacentHTML('beforeend', '<fieldset class="section-style-controls" id="sectionStyleControls"><legend>Text &amp; image style</legend><label>Font<select id="editFontFamily"><option value="Manrope">Manrope</option><option value="Georgia">Georgia</option><option value="DM Mono">DM Mono</option><option value="Verdana">Verdana</option></select></label><label>Font size <output id="editFontSizeValue">14px</output><input id="editFontSize" type="range" min="10" max="40" value="14" /></label><label>Text alignment<select id="editTextAlign"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></label><label>Image alignment<select id="editImageAlign"><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></label><label>Image width <output id="editImageWidthValue">100%</output><input id="editImageWidth" type="range" min="25" max="100" value="100" /></label></fieldset>');
  $('#editFontSize').addEventListener('input', () => { $('#editFontSizeValue').textContent = `${$('#editFontSize').value}px`; });
  $('#editImageWidth').addEventListener('input', () => { $('#editImageWidthValue').textContent = `${$('#editImageWidth').value}%`; });
}
function defaultProducts() { return [{ name: 'Everyday object', description: 'A useful piece, made to last.', rating: '4.9', price: '₹1,299' }, { name: 'Weekend edition', description: 'Thoughtful details for slower days.', rating: '4.8', price: '₹1,899' }, { name: 'The essential set', description: 'A considered collection for your routine.', rating: '5.0', price: '₹2,499' }]; }
function importProjectFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const imported = data.format === 'cortexweb-template' ? data.project : data.projects?.[0];
      if (!imported || !imported.name || (!imported.builderPages && !imported.builderSections)) throw new Error('Invalid template');
      const project = JSON.parse(JSON.stringify(imported));
      project.id = Date.now(); project.name = `${project.name} (imported)`; project.status = 'In progress'; project.updated = 'Just now'; delete project.publishedUrl;
      projects.unshift(project); save(); renderAll(); openBuilder(project.id); showToast('Template imported into a new project.');
    } catch { showToast('That file is not a valid CortexWeb template.'); }
    event.target.value = '';
  };
  reader.readAsText(file);
}
function renderCanvas() {
  ensurePages();
  $('#builderCanvas').classList.add('themed-page');
  $('#builderCanvas').dataset.theme = activeProject.builderTheme || 'studio';
  const sections = activeProject.builderSections || [];
  activeProject.builderSections = sections;
  $('#canvasEmpty').style.display = sections.length ? 'none' : 'flex';
  $('#builderCanvas').querySelectorAll('.canvas-section').forEach((node) => node.remove());
  sections.forEach((section, index) => $('#builderCanvas').insertAdjacentHTML('beforeend', sectionMarkup(section, index)));
  if (document.body.classList.contains('user-mode')) $$('#builderCanvas .section-controls').forEach((controls) => controls.insertAdjacentHTML('afterbegin', '<button class="duplicate-section" type="button" title="Duplicate section">＋</button>'));
  $$('#builderCanvas .canvas-section').forEach((section) => { section.addEventListener('click', (event) => { if (!event.target.closest('.section-controls') && !event.target.closest('.add-product')) selectSection(Number(section.dataset.sectionIndex)); }); section.addEventListener('dragstart', (event) => { event.dataTransfer.setData('application/x-cortex-section', section.dataset.sectionIndex); section.classList.add('dragging'); }); section.addEventListener('dragend', () => section.classList.remove('dragging')); section.querySelector('.remove-section').addEventListener('click', (event) => { event.stopPropagation(); removeSection(Number(section.dataset.sectionIndex)); }); section.querySelector('.duplicate-section')?.addEventListener('click', (event) => { event.stopPropagation(); duplicateSection(Number(section.dataset.sectionIndex)); }); section.querySelector('.add-product')?.addEventListener('click', (event) => { event.stopPropagation(); addProduct(Number(section.dataset.sectionIndex)); }); section.querySelectorAll('.move-section').forEach((button) => button.addEventListener('click', (event) => { event.stopPropagation(); moveSection(Number(section.dataset.sectionIndex), button.dataset.move); })); });
  save();
}
function duplicateSection(index) { const copy = JSON.parse(JSON.stringify(activeProject.builderSections[index])); activeProject.builderSections.splice(index + 1, 0, copy); activeProject.builderPages[activePageIndex].sections = activeProject.builderSections; selectedSection = index + 1; renderCanvas(); selectSection(selectedSection); showToast('Section duplicated.'); }
function removeSection(index) { const removed = activeProject.builderSections.splice(index, 1)[0]; activeProject.builderPages[activePageIndex].sections = activeProject.builderSections; selectedSection = null; $('#inspectorForm').classList.remove('visible'); $('#inspectorEmpty').style.display = 'block'; renderCanvas(); showToast(`${blockDefinitions.find((block) => block.type === removed.type)?.label || 'Section'} removed.`); }
function moveSection(index, direction) { const sections = activeProject.builderSections; const destination = direction === 'top' ? 0 : direction === 'bottom' ? sections.length - 1 : direction === 'up' ? index - 1 : index + 1; if (destination < 0 || destination >= sections.length || destination === index) return; const [moved] = sections.splice(index, 1); sections.splice(destination, 0, moved); activeProject.builderPages[activePageIndex].sections = sections; selectedSection = destination; renderCanvas(); selectSection(destination); showToast('Section moved.'); }
function addSection(type) {
  ensurePages();
  const definition = blockDefinitions.find((block) => block.type === type);
  const newSection = { type, order: definition.order, content: { heading: definition.heading, description: definition.description, button: definition.button, products: type === 'product' ? defaultProducts() : undefined, navLinks: type === 'nav' ? ['Home', 'Products', 'Services', 'About', 'Contact'] : undefined } };
  activeProject.builderPages[activePageIndex].sections = [...activeProject.builderPages[activePageIndex].sections, newSection];
  activeProject.builderSections = activeProject.builderPages[activePageIndex].sections;
  renderCanvas(); selectedSection = activeProject.builderSections.indexOf(newSection); selectSection(selectedSection); showToast(`${definition.label} added to your page.`);
}
function addProduct(sectionIndex) { const section = activeProject.builderSections[sectionIndex]; if (!section || section.type !== 'product') return; section.content.products = section.content.products || defaultProducts(); const number = section.content.products.length + 1; section.content.products.push({ name: `New product ${number}`, description: 'Add a short product description.', rating: '5.0', price: '₹999' }); activeProject.builderPages[activePageIndex].sections = activeProject.builderSections; selectedSection = sectionIndex; renderCanvas(); save(); showToast('Product added to this page.'); }
function selectSection(index) {
  addTimesNewRomanOption();
  addJustifyOption();
  moveApplyButtonToEnd();
  selectedSection = index; const section = activeProject.builderSections[index]; const content = section.content;
  addInspectorStyleControls(); $('#inspectorEmpty').style.display = 'none'; $('#inspectorForm').classList.add('visible'); $('#editHeading').value = content.heading; $('#editDescription').value = content.description; $('#editButton').value = content.button; $('#editLink').value = content.link || ''; $('#editBackground').value = content.background || '#ffffff'; $('#editTextColor').value = content.textColor || '#172320'; $('#editButtonColor').value = content.buttonColor || '#172320'; $('#editFontFamily').value = content.fontFamily || 'Manrope'; $('#editFontSize').value = content.fontSize || 14; $('#editFontSizeValue').textContent = `${$('#editFontSize').value}px`; $('#editTextAlign').value = content.textAlign || 'left'; $('#editImageAlign').value = content.imageAlign || 'left'; $('#editImageWidth').value = content.imageWidth || 100; $('#editImageWidthValue').textContent = `${$('#editImageWidth').value}%`; $('#uploadPreview').style.backgroundImage = content.image ? `url(${content.image})` : content.backgroundImage ? `url(${content.backgroundImage})` : ''; $('#uploadPreview').textContent = content.image || content.backgroundImage ? '' : 'Upload an image to preview it here.';
  $$('#builderCanvas .canvas-section').forEach((node, nodeIndex) => node.classList.toggle('selected', nodeIndex === index));
}
$('#builderCanvas').addEventListener('dragover', (event) => { event.preventDefault(); const target = event.target.closest('.canvas-section'); $$('#builderCanvas .canvas-section').forEach((section) => section.classList.remove('drop-target')); if (target) target.classList.add('drop-target'); });
$('#builderCanvas').addEventListener('drop', (event) => { event.preventDefault(); const movedIndex = Number(event.dataTransfer.getData('application/x-cortex-section')); if (Number.isInteger(movedIndex) && event.dataTransfer.types.includes('application/x-cortex-section')) { const target = event.target.closest('.canvas-section'); const sections = activeProject.builderSections; const [moved] = sections.splice(movedIndex, 1); let targetIndex = sections.length; if (target) { targetIndex = Number(target.dataset.sectionIndex); const insertAfter = event.clientY > target.getBoundingClientRect().top + target.getBoundingClientRect().height / 2; if (insertAfter) targetIndex += 1; if (movedIndex < targetIndex) targetIndex -= 1; } sections.splice(Math.max(0, targetIndex), 0, moved); selectedSection = targetIndex; renderCanvas(); showToast('Section moved.'); } else { addSection(event.dataTransfer.getData('text/plain')); } });
function readImage(file, callback) { if (!file) return callback(null); const reader = new FileReader(); reader.onload = () => callback(reader.result); reader.readAsDataURL(file); }
function refreshInspectorPreview(content) { $('#uploadPreview').style.backgroundImage = content.image ? `url(${content.image})` : content.backgroundImage ? `url(${content.backgroundImage})` : ''; $('#uploadPreview').textContent = content.image || content.backgroundImage ? '' : 'Upload an image to preview it here.'; }
$('#editImage').addEventListener('change', (event) => readImage(event.target.files[0], (image) => { if (activeProject && selectedSection !== null) { activeProject.builderSections[selectedSection].content.image = image; activeProject.builderPages[activePageIndex].sections = activeProject.builderSections; save(); refreshInspectorPreview(activeProject.builderSections[selectedSection].content); renderCanvas(); selectSection(selectedSection); } }));
$('#editBackgroundImage').addEventListener('change', (event) => readImage(event.target.files[0], (image) => { if (activeProject && selectedSection !== null) { activeProject.builderSections[selectedSection].content.backgroundImage = image; activeProject.builderPages[activePageIndex].sections = activeProject.builderSections; save(); refreshInspectorPreview(activeProject.builderSections[selectedSection].content); renderCanvas(); selectSection(selectedSection); } }));
$('#inspectorForm').addEventListener('submit', (event) => { event.preventDefault(); const content = activeProject.builderSections[selectedSection].content; content.heading = $('#editHeading').value; content.description = $('#editDescription').value; content.button = $('#editButton').value; content.link = $('#editLink').value; content.background = $('#editBackground').value; content.textColor = $('#editTextColor').value; content.buttonColor = $('#editButtonColor').value; content.fontFamily = $('#editFontFamily').value; content.fontSize = Number($('#editFontSize').value); content.textAlign = $('#editTextAlign').value; content.imageAlign = $('#editImageAlign').value; content.imageWidth = Number($('#editImageWidth').value); save(); renderCanvas(); selectSection(selectedSection); showToast('Section styling and content updated.'); });
$('#closeInspector').addEventListener('click', () => { selectedSection = null; $('#inspectorForm').classList.remove('visible'); $('#inspectorEmpty').style.display = 'block'; $$('#builderCanvas .canvas-section').forEach((node) => node.classList.remove('selected')); });
$('#backToProjects').addEventListener('click', () => navigate('projects'));
$('#previewButton').addEventListener('click', () => { $('#builderView').classList.toggle('preview-mode'); showToast($('#builderView').classList.contains('preview-mode') ? 'Preview mode enabled.' : 'Back to editing.'); });
function navigateHostedPage(pageIndex) {
  if (!activeProject || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= activeProject.builderPages.length) return;
  if (document.body.classList.contains('public-mode')) {
    const url = new URL(location.href);
    url.searchParams.set('page', String(pageIndex));
    window.history.pushState({ hostedPage: pageIndex }, '', url);
  }
  renderHostedPage(pageIndex);
}
function hostedNavigationSlug(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}
function renderHostedPage(pageIndex) {
  ensurePages();
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= activeProject.builderPages.length) pageIndex = 0;
  activePageIndex = pageIndex;
  const page = activeProject.builderPages[pageIndex];
  activeProject.builderSections = page.sections;
  const settings = activeProject.siteSettings || {};
  const pageNav = activeProject.builderPages.map((item, index) => `<button class="hosted-page-tab ${index === pageIndex ? 'active' : ''}" data-hosted-page="${index}" aria-current="${index === pageIndex ? 'page' : 'false'}">${escapeHtml(item.name)}</button>`).join('');
  const sections = page.sections.map((section, index) => sectionMarkup(section, index)).join('');
  $('#hostedSite').innerHTML = `<nav class="hosted-page-nav" aria-label="Website pages">${pageNav}</nav><header class="hosted-site-intro"><h1>${escapeHtml(settings.title || activeProject.name)}</h1>${settings.description ? `<p>${escapeHtml(settings.description)}</p>` : ''}</header><div class="hosted-page-content">${sections}</div>`;
  $('#hostedSite').classList.add('themed-page');
  $('#hostedSite').dataset.theme = activeProject.builderTheme || 'studio';
  $('#hostedSite').style.setProperty('--site-accent', settings.accent || '#d8f36b');
  $('#hostedSite').querySelectorAll('.section-controls').forEach((control) => control.remove());
  $('#hostedSite').querySelectorAll('.canvas-section').forEach((section) => { section.classList.remove('selected'); section.removeAttribute('draggable'); });
  $('#hostedSite').querySelectorAll('.hosted-page-tab').forEach((tab) => tab.addEventListener('click', () => navigateHostedPage(Number(tab.dataset.hostedPage))));
  bindHostedInteractions();
}
window.addEventListener('popstate', () => {
  if (!document.body.classList.contains('public-mode') || !activeProject) return;
  const requestedPage = Number(new URLSearchParams(location.search).get('page') || 0);
  renderHostedPage(Number.isInteger(requestedPage) ? requestedPage : 0);
});
function bindHostedInteractions() {
  $('#hostedSite').querySelectorAll('.ready-form').forEach((form) => {
    form.noValidate = true;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      clearFormError(form);
      const data = Object.fromEntries(new FormData(form));
      const message = data.message || 'Account form submission';
      const slug = activeProject?.slug || activeProject?.publishedUrl?.match(/\/site\/([^/?]+)/)?.[1];
      try {
        if (backendEnabled && slug) await apiRequest(`/api/public/${encodeURIComponent(slug)}/submissions`, { method: 'POST', body: JSON.stringify({ name: data.name || 'Website visitor', email: data.email, message, formType: form.dataset.formType }) });
        form.reset();
        showToast('Thanks. Your submission was received.');
      } catch (error) { showFormError(form, error.message); }
    });
  });
  $('#hostedSite').querySelectorAll('.faq-lines span').forEach((item) => item.addEventListener('click', () => {
    item.classList.toggle('expanded');
    item.querySelector('b').textContent = item.classList.contains('expanded') ? '−' : '＋';
  }));
  $('#hostedSite').querySelectorAll('[data-nav-link]').forEach((link) => link.addEventListener('click', (event) => {
    const target = hostedNavigationSlug(link.textContent);
    const pages = activeProject.builderPages || [];
    const pageIndex = pages.findIndex((page) => hostedNavigationSlug(page.name) === target);
    if (pageIndex >= 0) {
      event.preventDefault();
      navigateHostedPage(pageIndex);
      return;
    }
    const sectionAliases = { products: 'product', services: 'feature', about: 'text', contact: 'form' };
    const matchingSection = [...$('#hostedSite').querySelectorAll('.canvas-section')].find((section) => {
      const heading = hostedNavigationSlug(section.querySelector('h2')?.textContent);
      const type = section.classList.contains(`section-${sectionAliases[target] || target}`);
      return heading === target || type;
    });
    if (matchingSection) {
      event.preventDefault();
      matchingSection.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    }
  }));
  $('#hostedSite').querySelectorAll('.canvas-button[href="#"]').forEach((button) => button.addEventListener('click', (event) => {
    event.preventDefault();
    showToast('Add a destination link in the section settings.');
  }));
}
function showHostedSite() { ensurePages(); renderHostedPage(activePageIndex); $('#hostedUrl').textContent = activeProject.publishedUrl; $('#hostedUrl').href = activeProject.publishedUrl; $('#hostedModal').classList.add('open'); }
function publishedUrlFor(project) { return project.publishedUrl || `${location.origin}${location.pathname}?site=${project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}`; }
async function publishCurrentSite() {
  if (!activeProject) { showToast('Open a project before publishing.'); return; }
  if (!backendEnabled) {
    showToast('Deploy needs a connected server so your website and URL work in other browsers.');
    return;
  }
  ensurePages();
  const project = projectSaveSnapshot(activeProject);
  try {
    setSaveState('Saving...');
    const timer = saveTimers.get(project.id);
    if (timer) clearTimeout(timer);
    saveTimers.delete(project.id);
    const saved = await saveBackendProject(project);
    if (!saved) { setSaveState('Save protected'); return; }
    const result = await apiRequest(`/api/projects/${project.id}/publish`, { method: 'POST', body: JSON.stringify({}) });
    const updated = backendProject(result.project);
    Object.assign(activeProject, updated);
    activeProject.publishedUrl = `${location.origin}${result.publicUrl}`;
    setSaveState('Saved');
    $('#publishedLinkBar').classList.add('visible');
    $('#editorPublishedUrl').textContent = activeProject.publishedUrl;
    $('#editorPublishedUrl').href = activeProject.publishedUrl;
    showHostedSite();
    showToast(`Website updated and published at ${activeProject.publishedUrl}`);
  } catch (error) {
    console.error(`[CortexWeb] Failed to publish project ${project.id}.`, error);
    setSaveState('Save failed');
    showToast(error.message);
  }
}
async function copyPublishedLink() { const url = activeProject?.publishedUrl; if (!url) return; try { await navigator.clipboard.writeText(url); showToast('Published link copied.'); } catch { const helper = document.createElement('textarea'); helper.value = url; document.body.appendChild(helper); helper.select(); document.execCommand('copy'); helper.remove(); showToast('Published link copied.'); } }
$('#publishButton').addEventListener('click', publishCurrentSite);
$('#importFile').addEventListener('change', importProjectFile);
function addProfilePage() {
  if ($('#profileView')) return;
  $('.main-content').insertAdjacentHTML('beforeend', `
    <section class="page-view profile-view" id="profileView">
      <div class="profile-hero">
        <div><p class="eyebrow">Your account</p><h1>Your profile</h1><p class="heading-copy">Manage your identity and keep your website workspace personal.</p></div>
        <button class="outline-button" id="profileBack">← Back to builder</button>
      </div>
      <div class="profile-grid">
        <div class="profile-card profile-identity"><div class="profile-avatar" id="profileAvatar">U</div><div><h2 id="profileNameDisplay">Website owner</h2><p id="profileEmailDisplay">you@example.com</p><p id="profileBioDisplay">Creator workspace</p></div><span class="profile-status">● Active account</span></div>
        <form class="profile-card profile-form" id="profileForm">
          <h2>Customize your profile</h2>
          <label>Full name<input id="profileName" required maxlength="60" /></label>
          <label>Email address<input id="profileEmail" type="email" required maxlength="100" /></label>
          <label>Workspace name<input id="profileWorkspace" required maxlength="60" /></label>
          <label>Short bio<textarea id="profileBio" maxlength="120" placeholder="Tell visitors what you create"></textarea></label>
          <label>Avatar color<input id="profileColor" type="color" value="#d8f36b" /></label>
          <button class="primary-button" type="submit">Save profile</button>
          <button class="outline-button danger-button" id="deleteAccountButton" type="button">Delete account</button>
        </form>
        <section class="profile-card profile-security">
          <h2>Change password</h2>
          <p>Use your current password to set a new one.</p>
          <form id="changePasswordForm" class="profile-security-form">
            <label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required /></label>
            <label>New password<input name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required /></label>
            <label>Confirm new password<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required /></label>
            <button class="primary-button" type="submit">Update password</button>
          </form>
        </section>
        <div class="profile-card profile-stats"><h2>Workspace snapshot</h2><div><strong id="profileProjectCount">0</strong><span>Projects</span></div><div><strong id="profileLiveCount">0</strong><span>Published sites</span></div><div><strong id="profileSectionCount">0</strong><span>Built sections</span></div></div>
        <div class="profile-card profile-activity"><h2>Recent activity</h2><div id="profileActivity"></div></div>
      </div>
    </section>
  `);
  const profileVisual = $('.auth-art').cloneNode(true); profileVisual.className = 'profile-visual'; $('.profile-grid').append(profileVisual);
  $('#profileColor').closest('label').style.display = 'none';
  $('#profileBack').addEventListener('click', () => navigate('builder'));
  $('#deleteAccountButton').addEventListener('click', deleteCurrentAccount);
  $('#profileForm').addEventListener('submit', (event) => { event.preventDefault(); const user = JSON.parse(localStorage.getItem('cortexweb_user') || '{}'); user.name = $('#profileName').value.trim(); user.email = $('#profileEmail').value.trim(); user.bio = $('#profileBio').value.trim(); user.avatarColor = $('#profileColor').value; user.role = 'user'; localStorage.setItem('cortexweb_user', JSON.stringify(user)); $('.user-profile strong').textContent = user.name; renderProfile(); showToast('Profile updated successfully.'); });
  $('#changePasswordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form));
    if (data.newPassword !== data.confirmPassword) {
      showFieldError(form.elements.confirmPassword, 'Passwords do not match.');
      return;
    }
    try {
      if (backendEnabled) {
        await apiRequest('/api/auth/password', { method: 'POST', body: JSON.stringify(data) });
      } else {
        const user = JSON.parse(localStorage.getItem('cortexweb_user') || 'null');
        if (!user?.passwordHash) throw new Error('Password changes for this account require a connected server.');
        const [currentHash, nextHash] = await Promise.all([hashPassword(data.currentPassword), hashPassword(data.newPassword)]);
        if (!currentHash || !nextHash) throw new Error('Secure password changes require a secure browser context.');
        if (currentHash !== user.passwordHash) throw new Error('Your current password is incorrect.');
        user.passwordHash = nextHash;
        localStorage.setItem('cortexweb_user', JSON.stringify(user));
      }
      form.reset();
      showToast('Password changed successfully.');
    } catch (error) {
      showFormError(form, error.message || 'Could not change your password.');
    }
  });
}
function renderProfile() {
  const user = JSON.parse(localStorage.getItem('cortexweb_user') || '{}');
  const initials = (user.name || 'User').split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase();
  $('#profileAvatar').textContent = initials; $('#profileAvatar').style.backgroundColor = user.avatarColor || '#d8f36b'; $('#profileNameDisplay').textContent = user.name || 'Website owner'; $('#profileEmailDisplay').textContent = user.email || 'you@example.com'; $('#profileBioDisplay').textContent = user.bio || 'Creator workspace'; $('#profileName').value = user.name || ''; $('#profileEmail').value = user.email || ''; $('#profileBio').value = user.bio || ''; $('#profileColor').value = user.avatarColor || '#d8f36b';
  $('#profileProjectCount').textContent = projects.length; $('#profileLiveCount').textContent = projects.filter((project) => project.status === 'Live').length; $('#profileSectionCount').textContent = projects.reduce((total, project) => total + (project.builderPages || []).reduce((count, page) => count + page.sections.length, 0), 0); $('#profileActivity').innerHTML = activity.slice(0, 5).map((item) => `<div class="profile-activity-row"><span>${item.icon}</span><div><strong>${item.title}</strong><small>${item.detail}</small><time>${item.time}</time></div></div>`).join('');
}
async function deleteCurrentAccount() {
  const confirmed = window.confirm('This will permanently delete your account and all associated data. Continue?');
  if (!confirmed) return;
  try {
    if (backendEnabled) {
      await apiRequest('/api/auth/account', { method: 'DELETE' });
    }
    localStorage.removeItem('cortexweb_user');
    localStorage.removeItem('cortexweb_projects');
    localStorage.removeItem('cortexweb_connections');
    localStorage.removeItem('cortexweb_activity');
    backendEnabled = false;
    backendUser = null;
    csrfToken = null;
    document.body.classList.remove('user-mode');
    showAuthGate();
    navigate('builder');
    showToast('Account deleted.');
    setTimeout(() => window.location.reload(), 500);
  } catch (error) {
    showToast(error.message || 'Unable to delete account.');
  }
}
function logoutUser() { localStorage.removeItem('cortexweb_user'); document.body.classList.remove('user-mode'); showAuthGate(); navigate('builder'); showToast('You have been logged out.'); }
function addExportControls() {
  if (!document.body.classList.contains('user-mode') || $('#importTemplate')) return;
  const actions = $('.builder-actions');
  actions.insertAdjacentHTML('afterbegin', '<button class="outline-button" id="importTemplate">⇧ Upload template</button>');
  $('#importTemplate').addEventListener('click', () => $('#importFile').click());
  if (!$('#profileButton')) { actions.insertAdjacentHTML('beforeend', '<button class="outline-button" id="builtinTemplatesButton">▦ Inbuilt templates</button><button class="outline-button" id="databaseAccessButton">⌘ Database access</button><button class="outline-button" id="leadsButton">✉ Leads</button><button class="outline-button" id="profileButton">◯ Profile</button><button class="outline-button logout-button" id="logoutButton">↪ Log out</button>'); $('#builtinTemplatesButton').addEventListener('click', () => { setupTemplateModal(); renderBuilderBlocks(); $('#templateModal').classList.add('open'); }); $('#databaseAccessButton').addEventListener('click', () => navigate('connections')); $('#leadsButton').addEventListener('click', () => { navigate('leads'); loadLeads(); }); $('#profileButton').addEventListener('click', () => { renderProfile(); navigate('profile'); $('#profileView').classList.add('active-view'); }); $('#logoutButton').addEventListener('click', logoutUser); }
}
$('#closeHosted').addEventListener('click', () => $('#hostedModal').classList.remove('open'));
$('#copyHostedUrl').addEventListener('click', async () => { const url = $('#hostedUrl').textContent; let copied = false; try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(url); copied = true; } } catch { copied = false; } if (!copied) { const helper = document.createElement('textarea'); helper.value = url; helper.setAttribute('readonly', ''); helper.style.position = 'fixed'; helper.style.opacity = '0'; document.body.appendChild(helper); helper.select(); copied = document.execCommand('copy'); helper.remove(); } showToast(copied ? 'Thank you for using CortexWeb. Hosted URL copied.' : 'Copy blocked by the browser. Select the URL to copy it.'); });
function applyRole(user) {
  const normalizedUser = { ...user, role: 'user' };
  localStorage.setItem('cortexweb_user', JSON.stringify(normalizedUser));
  document.body.classList.add('user-mode');
  $('.workspace-switcher strong').textContent = normalizedUser?.workspace || 'My workspace';
  $('.user-profile strong').textContent = normalizedUser?.name || 'Website owner';
  let userProject = projects.find((project) => project.client === normalizedUser.name) || projects[0];
  if (!userProject) { const initials = (normalizedUser.name || 'User').split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase(); userProject = { id: Date.now(), name: 'My first website', client: normalizedUser.name || 'Website owner', type: 'Marketing website', status: 'In progress', initials, color: 'purple', updated: 'Just now', brief: 'Your starter website is ready to customize.' }; projects = [userProject]; save(); renderAll(); }
  openBuilder(userProject.id);
}
function showAuthGate() {
  $('.auth-gate').classList.remove('hidden');
}
function hideAuthGate() {
  document.activeElement?.blur();
  $('.auth-gate').classList.add('hidden');
  window.scrollTo(0, 0);
}
function switchAuthView(view) {
  const tabs = $$('.auth-tab');
  const login = $('#loginForm');
  const register = $('#registerForm');
  const reset = $('#passwordResetForm');
  const isLogin = view === 'login';
  const isRegister = view === 'register';
  const isReset = view === 'forgot';
  tabs.forEach((tab) => tab.classList.toggle('active', tab.dataset.authView === view));
  $('.auth-tabs').style.display = isReset ? 'none' : 'flex';
  login.classList.toggle('visible', isLogin);
  register.classList.toggle('visible', isRegister);
  reset.classList.toggle('visible', isReset);
}

let registrationAwaitingOtp = false;
let pendingRegistrationData = null;
async function sendRegistrationOtp(data) {
  await apiRequest('/api/auth/otp/send', { method: 'POST', body: JSON.stringify(data) });
  registrationAwaitingOtp = true;
  $('#registerForm').querySelectorAll('label').forEach((label) => { label.hidden = true; label.style.display = 'none'; });
  $('#registerOtpField').hidden = false;
  $('#registerOtpField').style.display = 'grid';
  $('#registerOtpCode').required = true;
  $('#resendRegisterOtp').hidden = false;
  $('#resendRegisterOtp').style.display = 'inline-flex';
  $('#registerForm .auth-submit').innerHTML = 'Verify code <span>→</span>';
  $('#registerOtpCode').focus();
}
$('#registerForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  if (!registrationAwaitingOtp && data.password !== data.confirmPassword) { showAuthError('Passwords do not match.'); return; }
  try {
    if (!registrationAwaitingOtp) {
      pendingRegistrationData = data;
      await sendRegistrationOtp(pendingRegistrationData);
      showToast(`A verification code was sent to ${data.email}.`);
      return;
    }
    const result = await apiRequest('/api/auth/otp/verify', { method: 'POST', body: JSON.stringify({ code: data.verificationCode }) });
    backendEnabled = true;
    backendUser = result.user;
    await hydrateBackend();
    hideAuthGate();
    applyRole(backendUser);
    if (sessionStorage.getItem('cortex_open_database') === '1') {
      sessionStorage.removeItem('cortex_open_database');
      navigate('connections');
    }
    showToast('Email verified. Your workspace is ready.');
  } catch (error) {
    if (!backendEnabled && !registrationAwaitingOtp && error.message === 'Backend unavailable.') {
      const passwordHash = await hashPassword(data.password);
      if (!passwordHash) { showAuthError('Secure password storage requires a secure browser context.'); return; }
      const user = { name: data.name, email: data.email, workspace: data.workspace, projectName: data.projectName, projectType: data.projectType, passwordHash, role: 'user' };
      localStorage.setItem('cortexweb_user', JSON.stringify(user));
      const initials = user.name.split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase();
      projects = [{ id: Date.now(), name: user.projectName, client: user.name, type: user.projectType, status: 'In progress', initials, color: 'purple', updated: 'Just now', brief: 'Your first CortexWeb project is ready. Add sections, edit the copy, and publish when it feels right.' }];
      activity = [{ icon: '✦', title: 'Workspace created', detail: `${user.projectName} · ready to build`, time: 'Just now' }];
      save(); renderAll(); switchAuthView('login');
      $('#loginForm input[name="email"]').value = user.email;
      $('#loginForm input[name="password"]').value = '';
      showToast('Account created. Please log in to continue.');
      return;
    }
    showAuthError(error.message);
  }
});
function setupAuth() {
  const panel = $('.auth-panel');
  let route = location.pathname;
  const requestedView = new URLSearchParams(location.search).get('view');
  if (route === '/connect-database' || route === '/database' || requestedView === 'database') {
    sessionStorage.setItem('cortex_open_database', '1');
    window.history.replaceState({}, '', '/?view=register');
    route = '/register';
  } else if (requestedView === 'register') {
    route = '/register';
  } else if (requestedView === 'login') {
    route = '/login';
  }
  if (route === '/') {
    $('#authGate').classList.add('landing-mode');
  } else {
    $('#landingPage').remove();
  }
  if (route === '/connect-database' || route === '/database') {
    window.history.replaceState({}, '', '/register');
  }
  panel.querySelector('.auth-copy > p:last-child').textContent = 'Start with a blank page or choose a multi-page template. Edit each section and publish when your site is ready.';
  $('#connectionModalCopy').textContent = 'CortexWeb can host a dedicated database or connect to a MySQL server you provide.';
  panel.querySelector('.auth-copy').insertAdjacentHTML('afterend', `
    <div class="auth-tabs"><button type="button" class="auth-tab active" data-auth-view="login">Log in</button><button type="button" class="auth-tab" data-auth-view="register">Create account</button></div>
    <form id="loginForm" class="register-form auth-form">
      <label>Email address<input name="email" type="email" autocomplete="username" required placeholder="you@example.com" /></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required placeholder="Enter your password" /></label>
      <label class="remember-field"><input name="remember" type="checkbox" /> Remember me</label>
      <button type="button" class="auth-recovery-link" id="forgotPasswordButton">Forgot password?</button>
      <button class="primary-button auth-submit" type="submit">Log in <span>→</span></button>
      <p class="auth-note">Accounts use server-side password hashing when the Node server is available.</p>
    </form>
    <form id="passwordResetForm" class="register-form auth-form">
      <label>Email address<input id="passwordResetEmail" name="email" type="email" autocomplete="email" required placeholder="you@example.com" /></label>
      <div class="auth-reset-fields" id="passwordResetFields" hidden>
        <label>Reset code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required disabled placeholder="6-digit code" /></label>
        <label>New password<input name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required disabled placeholder="At least 8 characters" /></label>
        <label>Confirm new password<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required disabled placeholder="Repeat your new password" /></label>
      </div>
      <button class="primary-button auth-submit" id="passwordResetSubmit" type="submit">Send reset code <span>→</span></button>
      <p class="auth-note" id="passwordResetHint">We’ll email a one-time reset code if this address has an account.</p>
      <button type="button" class="auth-back-link" id="passwordResetBack">← Back to log in</button>
    </form>
  `);
  $('#loginForm .auth-note').textContent = 'Accounts use server-side password hashing when the Node server is available.';
  const resetForm = $('#passwordResetForm');
  let passwordResetAwaitingCode = false;
  const resetPasswordRecoveryForm = () => {
    passwordResetAwaitingCode = false;
    resetForm.reset();
    clearFieldErrors(resetForm);
    resetForm.querySelector('.auth-error')?.remove();
    $('#passwordResetFields').hidden = true;
    $('#passwordResetFields').querySelectorAll('input').forEach((field) => { field.disabled = true; });
    $('#passwordResetEmail').readOnly = false;
    $('#passwordResetSubmit').innerHTML = 'Send reset code <span>→</span>';
    $('#passwordResetHint').textContent = 'We’ll email a one-time reset code if this address has an account.';
  };
  $('#forgotPasswordButton').addEventListener('click', () => {
    const email = $('#loginForm').elements.email.value.trim();
    resetPasswordRecoveryForm();
    $('#passwordResetEmail').value = email;
    switchAuthView('forgot');
    $('#passwordResetEmail').focus();
  });
  $('#passwordResetBack').addEventListener('click', () => {
    resetPasswordRecoveryForm();
    switchAuthView('login');
  });
  resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(resetForm));
    if (!backendEnabled) {
      showAuthError('Password recovery needs a connected server with email verification configured.');
      return;
    }
    if (!passwordResetAwaitingCode) {
      try {
        await apiRequest('/api/auth/password-reset/send', { method: 'POST', body: JSON.stringify({ email: data.email }) });
        passwordResetAwaitingCode = true;
        $('#passwordResetFields').hidden = false;
        $('#passwordResetFields').querySelectorAll('input').forEach((field) => { field.disabled = false; });
        $('#passwordResetEmail').readOnly = true;
        $('#passwordResetSubmit').innerHTML = 'Reset password <span>→</span>';
        $('#passwordResetHint').textContent = 'If an account exists for that address, a reset code has been sent. Codes expire in 10 minutes.';
        $('#passwordResetFields input[name="code"]').focus();
      } catch (error) {
        showAuthError(error.message);
      }
      return;
    }
    if (data.newPassword !== data.confirmPassword) {
      showFieldError(resetForm.elements.confirmPassword, 'Passwords do not match.');
      return;
    }
    try {
      await apiRequest('/api/auth/password-reset/verify', { method: 'POST', body: JSON.stringify(data) });
      resetPasswordRecoveryForm();
      switchAuthView('login');
      $('#loginForm').elements.email.value = data.email;
      $('#loginForm').elements.password.value = '';
      showToast('Password reset. Log in with your new password.');
    } catch (error) {
      showAuthError(error.message);
    }
  });
  const register = $('#registerForm');
  register.classList.add('auth-form');
  register.querySelector('.auth-submit').insertAdjacentHTML('beforebegin', '<label id="registerOtpField" hidden>Email verification code<input id="registerOtpCode" name="verificationCode" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" /></label><button id="resendRegisterOtp" class="outline-button auth-otp-resend" type="button" hidden>Send a new code</button>');
  $('#registerOtpField').style.display = 'none';
  $('#resendRegisterOtp').style.display = 'none';
  $('#resendRegisterOtp').addEventListener('click', async () => { try { await sendRegistrationOtp(pendingRegistrationData); $('#registerOtpCode').value = ''; showToast('A new verification code was sent.'); } catch (error) { showAuthError(error.message); } });
  const login = $('#loginForm');
  const registerRoute = route === '/register';
  login.classList.toggle('visible', !registerRoute);
  register.classList.toggle('visible', registerRoute);
  $$('.auth-tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.authView === (registerRoute ? 'register' : 'login')));
  $$('.auth-tab').forEach((tab) => tab.addEventListener('click', () => switchAuthView(tab.dataset.authView)));
  login.addEventListener('submit', async (event) => { event.preventDefault(); const data = Object.fromEntries(new FormData(event.target)); try { const result = await apiRequest('/api/auth/login', { method: 'POST', body: JSON.stringify(data) }); backendEnabled = true; backendUser = result.user; await hydrateBackend(); hideAuthGate(); applyRole(backendUser); if (sessionStorage.getItem('cortex_open_database') === '1') { sessionStorage.removeItem('cortex_open_database'); navigate('connections'); } showToast(`Welcome back, ${backendUser.name.split(' ')[0]}.`); } catch (error) { if (backendEnabled || error.message !== 'Backend unavailable.') { showAuthError(error.message); return; } const savedUser = JSON.parse(localStorage.getItem('cortexweb_user') || 'null'); const passwordHash = await hashPassword(data.password); if (!savedUser || !passwordHash || savedUser.email.toLowerCase() !== data.email.toLowerCase() || savedUser.passwordHash !== passwordHash) { showAuthError('Email or password is incorrect.'); return; } hideAuthGate(); applyRole(savedUser); if (sessionStorage.getItem('cortex_open_database') === '1') { sessionStorage.removeItem('cortex_open_database'); navigate('connections'); } showToast(`Welcome back, ${savedUser.name.split(' ')[0]}.`); } });
}
function showAuthError(message) { const form = $('.auth-form.visible') || $('#loginForm'); let note = form.querySelector('.auth-error'); if (!note) { note = document.createElement('p'); note.className = 'auth-error'; form.appendChild(note); } note.textContent = message; note.hidden = false; }
setupAuth();
const storedUser = JSON.parse(localStorage.getItem('cortexweb_user') || 'null');
const publishedSlug = new URLSearchParams(location.search).get('site') || location.pathname.match(/^\/site\/([^/]+)$/)?.[1];
async function initializeBackend() {
  try {
    const csrfResponse = await fetch('/api/csrf', { credentials: 'same-origin' });
    if (!csrfResponse.ok) throw new Error(`Backend session initialization failed with HTTP ${csrfResponse.status}.`);
    csrfToken = (await csrfResponse.json()).csrfToken;
    const session = await apiRequest('/api/me');
    backendEnabled = true;
    if (session.user && !publishedSlug) {
      backendUser = session.user;
      await hydrateBackend();
      hideAuthGate();
      applyRole(backendUser);
      if (sessionStorage.getItem('cortex_open_database') === '1') {
        sessionStorage.removeItem('cortex_open_database');
        navigate('connections');
      }
    }
  } catch (error) {
    backendEnabled = false;
    console.error('[CortexWeb] Backend initialization failed.', error);
  }
}
initializeBackend();
async function initializePublicSite() {
  if (!publishedSlug) return;
  try {
    const result = await apiRequest(`/api/public/${encodeURIComponent(publishedSlug)}`);
    const publishedProject = backendProject(result.website);
    projects = [publishedProject];
    activeProject = publishedProject;
    document.body.classList.remove('user-mode');
    document.body.classList.add('public-mode');
    hideAuthGate();
    openBuilder(publishedProject.id);
    const requestedPage = Number(new URLSearchParams(location.search).get('page') || 0);
    activePageIndex = Number.isInteger(requestedPage) ? requestedPage : 0;
    showHostedSite();
  } catch (error) {
    console.error(`[CortexWeb] Failed to load published website "${publishedSlug}".`, error);
    const publishedProject = !error.status && !backendEnabled
      ? projects.find((project) => project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') === publishedSlug)
      : null;
    if (publishedProject) {
      document.body.classList.remove('user-mode');
      document.body.classList.add('public-mode');
      hideAuthGate();
      openBuilder(publishedProject.id);
      showHostedSite();
    } else {
      document.body.classList.add('public-mode');
      hideAuthGate();
      const message = error.status === 404
        ? 'This website is unavailable or has been unpublished.'
        : 'This website could not load. Check the server connection and try again.';
      $('#hostedSite').innerHTML = `<main class="published-site-error"><h1>Website unavailable</h1><p>${escapeHtml(message)}</p></main>`;
      $('#hostedModal').classList.add('open');
    }
  }
}
initializePublicSite();
window.addEventListener('storage', (event) => { if (!document.body.classList.contains('public-mode') || event.key !== 'cortexweb_projects') return; projects = JSON.parse(event.newValue || '[]'); const latest = projects.find((project) => project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') === publishedSlug); if (latest) { activeProject = latest; activePageIndex = 0; showHostedSite(); } });

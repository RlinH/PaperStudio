const launch = new URLSearchParams(location.hash.slice(1));
const session = launch.get('session');
if (session) {
  sessionStorage.setItem('paperstudio.session', session);
  sessionStorage.setItem('paperstudio.desktop', launch.get('desktop') || '');
  history.replaceState(null, '', location.pathname + location.search);
}

async function watchDesktopWindow() {
  try {
    const response = await api('/events?desktop=1', {raw: true});
    const reader = response.body.getReader();
    while (!(await reader.read()).done) {}
  } catch (error) {
    if (error.status === 401 || error.status === 403) return;
  }
  setTimeout(watchDesktopWindow, 350);
}

if (sessionStorage.getItem('paperstudio.desktop') === '1') void watchDesktopWindow();

export async function api(path, options = {}) {
  const token = sessionStorage.getItem('paperstudio.session');
  const {raw = false, body, ...rest} = options;
  const headers = new Headers(rest.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let input = body;
  if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) {
    headers.set('Content-Type', 'application/json');
    input = JSON.stringify(body);
  }
  const response = await fetch(path.startsWith('/api/v1/') ? path : '/api/v1' + path, {
    ...rest, headers, body: input, cache: 'no-store',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error?.message || `操作失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.code = data.error?.code;
    error.details = data.error?.details;
    throw error;
  }
  return raw ? response : response.json();
}

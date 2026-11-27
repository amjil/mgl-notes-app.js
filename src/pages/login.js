import { OidcError, finishOidcLogin, oidcConfig, startOidcLogin } from '../api/auth.js';
import { apiBase, setApiBase } from '../config.js';
import { navigate } from '../router.js';
import { t } from '../i18n.js';
import { h } from '../util.js';

const ERROR_KEYS = {
  access_denied: 'oidcErrCancelled',
  registration_closed: 'oidcErrRegistrationClosed',
  email_taken: 'oidcErrEmailTaken',
  identity_taken: 'oidcErrIdentityTaken',
  user_already_linked: 'oidcErrIdentityTaken',
  provider_unavailable: 'oidcErrUnavailable',
  invalid_state: 'oidcErrInvalidState',
  expired: 'oidcErrExpired',
};

function errorText(err) {
  if (err instanceof OidcError) return t(ERROR_KEYS[err.code] || 'oidcErrGeneric');
  return err?.message || String(err);
}

/**
 * Sign in with Mgl ID. Layout matches xamt vertical auth forms: columns flow
 * left → right; the Latin server field uses vertical-lr so it appears rotated.
 *
 * The same page handles the return trip: after mgl-id the server redirects to
 * `#/login?state=…&status=ok|error&result=…`.
 */
export function mountLogin(container, { query = {} } = {}) {
  const error = h('p', { class: 'auth__error', role: 'alert' });
  const hint = h('p', { class: 'auth__hint' }, t('oidcHint'));

  const serverInput = h('input', {
    class: 'mn-input mn-input-latin auth__input',
    type: 'url',
    name: 'server',
    value: apiBase(),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const serverField = h('label', { class: 'auth__field' },
    h('span', { class: 'auth__label' }, t('server')),
    serverInput);

  const submit = h('button', { type: 'submit', class: 'auth__submit' },
    h('span', { class: 'mn-text' }, t('loginWithMglId')));

  const form = h('form', { class: 'auth__form' }, serverField, hint, error, submit);

  let destroyed = false;
  const setBusy = (busy) => { submit.disabled = busy; };

  async function checkEnabled() {
    try {
      if (!(await oidcConfig()) && !destroyed) {
        error.textContent = t('oidcDisabled');
        submit.disabled = true;
      }
    } catch {
      /* unreachable server: leave the button usable so the user can fix the address */
    }
  }

  // Re-enable login button and clear stale server errors when the user edits the server URL.
  serverInput.addEventListener('input', () => {
    error.textContent = '';
    submit.disabled = false;
  });

  async function handleReturn() {
    const { state, status, result } = query;
    setBusy(true);
    hint.textContent = t('oidcSigningIn');
    try {
      await finishOidcLogin({ state, status, result });
      history.replaceState(null, '', `${location.pathname}${location.search}#/login`);
      navigate('/today', { replace: true });
    } catch (err) {
      if (destroyed) return;
      // Only strip callback params once consumed or rejected by the server.
      if (!err?.network) {
        history.replaceState(null, '', `${location.pathname}${location.search}#/login`);
      }
      hint.textContent = t('oidcHint');
      error.textContent = errorText(err);
      setBusy(false);
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    setApiBase(serverInput.value);
    setBusy(true);
    try {
      location.assign(await startOidcLogin());
    } catch (err) {
      error.textContent = errorText(err);
      setBusy(false);
    }
  });

  const page = h('div', { class: 'auth' },
    h('div', { class: 'auth__card' },
      h('div', { class: 'auth__brand mn-text' },
        h('span', { class: 'auth__title' }, t('appName')),
        h('span', { class: 'auth__subtitle' }, t('login'))),
      form));
  container.replaceChildren(page);

  if (query.state) handleReturn();
  else checkEnabled();

  return { destroy() { destroyed = true; } };
}

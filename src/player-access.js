import {
  canSetNewPassword,
  getCurrentSession,
  requestPasswordReset,
  setNewPassword,
  signInWithEmail,
  signInWithGoogle,
  signOut,
  signUpWithEmail,
  validateAuthInput,
  waitForPasswordRecovery,
} from './supabase.js?v=pinehurst-weekend-1';

// A single set of controls for both the direct portal and the public sign-in sheet.
// Membership and all authenticated reads stay in portal.js.
export function connectPlayerAccess(root, onSignedIn) {
  const byId = (id) => root.querySelector(`#${id}`);
  const form = byId('emailAuthForm');
  const submit = byId('emailAuthSubmit');
  const email = byId('emailAddress');
  const password = byId('emailPassword');
  const name = byId('displayName');
  const forgot = byId('forgotPassword');
  const google = byId('googleSignIn');
  const tabs = [byId('authModeSignIn'), byId('authModeSignUp')];
  const status = byId('authMessage');
  let mode = 'signin';
  let recoveryVerified = false;
  let pending = false;

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('is-error', error);
  }

  function busy(value) {
    pending = value;
    for (const control of [forgot, google, ...tabs]) control.disabled = value;
    submit.disabled = value || (mode === 'recovery' && !canSetNewPassword(mode, recoveryVerified));
  }

  function setMode(next) {
    mode = next;
    recoveryVerified = false;
    const signup = mode === 'signup';
    const recovery = mode === 'recovery';
    byId('displayNameField').hidden = !signup;
    name.required = signup;
    byId('emailAddressField').hidden = recovery;
    email.required = !recovery;
    password.autocomplete = signup || recovery ? 'new-password' : 'current-password';
    forgot.hidden = signup || recovery;
    submit.textContent = recovery ? 'Set new password' : signup ? 'Create account' : 'Sign in';
    for (const id of ['authModeSelector', 'authDivider', 'providerAccess']) byId(id).hidden = recovery;
    byId('authAccessNote').hidden = !signup;
    byId('authIntro').hidden = !recovery;
    const title = byId('authTitle');
    const italic = document.createElement('em');
    italic.textContent = recovery ? 'password.' : 'Your team.';
    title.replaceChildren(recovery ? 'Set a new ' : 'Your round. ', italic);
    tabs.forEach((tab, i) => {
      const active = i === Number(signup);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    const fields = byId('accessFields');
    fields.setAttribute('aria-labelledby', recovery ? 'authTitle' : tabs[Number(signup)].id);
    fields.setAttribute('role', recovery ? 'group' : 'tabpanel');
    message('');
    busy(pending);
  }

  async function run(action) {
    if (pending) return;
    busy(true);
    try {
      await action();
    } catch (error) {
      message(error.message || 'Sign-in is temporarily unavailable.', true);
    } finally {
      busy(false);
    }
  }

  tabs.forEach((tab, i) =>
    tab.addEventListener('click', () => {
      if (!pending && mode !== 'recovery') setMode(i ? 'signup' : 'signin');
    })
  );
  byId('authModeSelector').addEventListener('keydown', (event) => {
    if (pending || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tab =
      event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find((t) => t !== event.target);
    tab.click();
    tab.focus();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending) return;
    if (mode === 'recovery' && !canSetNewPassword(mode, recoveryVerified)) {
      message('Verify the password reset link before choosing a new password.', true);
      return;
    }
    const values = { mode, displayName: name.value, email: email.value, password: password.value };
    const errors = validateAuthInput(values);
    if (Object.keys(errors).length) {
      message(Object.values(errors)[0], true);
      return;
    }
    void run(async () => {
      if (mode === 'recovery') {
        message('Saving your new password…');
        await setNewPassword(values.password);
        recoveryVerified = false;
        password.value = '';
        await signOut();
        window.history.replaceState({}, '', new URL('portal.html', window.location.href).href);
        setMode('signin');
        message('Password updated. Sign in with your new password.');
        return;
      }
      if (mode === 'signup') {
        message('Creating your account…');
        const result = await signUpWithEmail(values);
        if (!result.session) {
          password.value = '';
          message(
            'First, verify your email. Then return here and sign in. After you sign in, your membership request will be sent to an administrator for approval.'
          );
          return;
        }
      } else {
        message('Signing in…');
        await signInWithEmail(values.email, values.password);
      }
      if (root.isConnected) onSignedIn();
    });
  });
  forgot.addEventListener('click', () => {
    if (mode !== 'signin') return;
    const errors = validateAuthInput({ mode: 'signin', email: email.value });
    if (errors.email) {
      message(errors.email, true);
      email.focus();
      return;
    }
    void run(async () => {
      message('Requesting a reset link…');
      await requestPasswordReset(email.value);
      message('Password reset instructions are on the way.');
    });
  });
  google.addEventListener('click', () => {
    if (mode !== 'recovery')
      void run(async () => {
        message('Opening secure sign-in…');
        await signInWithGoogle();
      });
  });
  setMode('signin');
  form.inert = false;
  return {
    async recover() {
      setMode('recovery');
      message('Verifying your password reset link…');
      const session = await waitForPasswordRecovery();
      if (!session) message('This password reset link is invalid or has expired. Request a new link.', true);
      else {
        recoveryVerified = true;
        busy(false);
        message('Reset link verified. Choose your new password.');
      }
      return session;
    },
  };
}

// Use the exact same static form, not a second login implementation or an OAuth iframe.
// Older browsers, stale HTML and existing sessions can always use the full portal.
export async function openPlayerAccess(dialog) {
  if (!dialog.showModal || (await getCurrentSession())) return false;
  const response = await fetch('portal.html', { cache: 'no-cache', mode: 'same-origin' });
  if (!response.ok) return false;
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');
  const view = page.querySelector('#authView[data-player-access]');
  if (!view) return false;
  const card = document.importNode(view, true);
  dialog.replaceChildren(card);
  connectPlayerAccess(card, () => location.assign('portal.html'));
  card.querySelector('.access-close').addEventListener('click', () => dialog.close());
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
  dialog.onclose = () => {
    dialog.replaceChildren();
  };
  dialog.showModal();
  dialog.scrollTop = 0;
  return true;
}

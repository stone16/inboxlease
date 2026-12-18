// Keep this static. The login CSP authorizes only the hash of these exact bytes.
export const loginScript=`(() => {
  const button = document.querySelector('.auth-form button');
  const status = document.querySelector('#verification-status');
  const timer = setTimeout(() => block('Verification is taking longer than expected. Check your connection and reload.'), 30000);
  function block(message) {
    clearTimeout(timer);
    button.disabled = true;
    status.textContent = message;
  }
  window.loginVerified = token => {
    if (!token) return window.loginFailed();
    clearTimeout(timer);
    button.disabled = false;
    status.textContent = 'Verification complete.';
  };
  window.loginFailed = () => block('Verification failed. Check your connection and reload.');
  window.loginExpired = () => block('Verification expired. Verify again or reload.');
  window.addEventListener('error', event => {
    if (event.target.id === 'turnstile-api') block('Verification could not load. Check your connection and reload.');
  }, true);
  window.addEventListener('offline', () => block('You are offline. Reconnect and reload.'));
  window.addEventListener('pageshow', event => {
    if (event.persisted) window.loginExpired();
  });
})();`;

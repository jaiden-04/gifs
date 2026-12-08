'use strict';
const e = new URLSearchParams(location.search).get('e');
if (e) {
  document.getElementById('errText').textContent = e === 'locked'
    ? 'Too many attempts. Try again in 15 minutes.'
    : 'Wrong username or password.';
  document.getElementById('err').classList.add('show');
}
customElements.whenDefined('md-icon-button').then(() => {
  const eye = document.getElementById('eye'), pw = document.querySelector('[name=password]');
  eye.addEventListener('click', () => { pw.type = eye.selected ? 'text' : 'password'; });
  document.querySelector('[name=username]').focus();
});

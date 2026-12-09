const e = new URLSearchParams(location.search).get('e');
const m = { bad: 'Wrong password.', locked: 'Too many tries. Wait 5 minutes.' }[e];
if (m) document.getElementById('msg').textContent = m;

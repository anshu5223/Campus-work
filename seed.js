// Fills the database with demo data so you can click around: `npm run seed`
process.env.DEV_ALLOW_ANY_EMAIL = '1';
const bcrypt = require('bcryptjs');
const db = require('./db');

const pw = bcrypt.hashSync('password123', 10);
const addUser = (name, email, college, role = 'member') =>
  db.prepare('INSERT OR IGNORE INTO users (name,email,password_hash,college,role) VALUES (?,?,?,?,?)').run(name, email, pw, college, role);

addUser('Admin', 'admin@demo.test', '', 'admin');
addUser('Asha (web dev)', 'asha@demo.test', 'IIT Ropar, CSE 3rd year');
addUser('Ravi (designer)', 'ravi@demo.test', 'IIT Ropar, EE 2nd year');
addUser('Meera (founder)', 'meera@demo.test', 'IIT Ropar, ME 4th year');

const id = e => db.prepare('SELECT id FROM users WHERE email=?').get(e).id;
const badge = (e, d, url) => db.prepare("INSERT OR IGNORE INTO badges (user_id,domain,portfolio_url,status) VALUES (?,?,?, 'approved')").run(id(e), d, url);
badge('asha@demo.test', 'Web Development', 'https://github.com/example');
badge('asha@demo.test', 'Bug Fixing', 'https://github.com/example');
badge('ravi@demo.test', 'Graphic Design', 'https://behance.net/example');

if (!db.prepare('SELECT 1 FROM jobs').get()) {
  const job = (t, d, c, k, b) => db.prepare('INSERT INTO jobs (requester_id,title,description,category,kind,budget) VALUES (?,?,?,?,?,?)').run(id('meera@demo.test'), t, d, c, k, b);
  job('Landing page for our hardware startup', 'We need a clean one-page site (hero, features, contact form) built in plain HTML/CSS or React. Design reference provided.', 'Web Development', 'startup_work', 4000);
  job('Logo + brand colours for a college fest', 'Looking for a simple logo, colour palette and two poster templates for our technical fest.', 'Graphic Design', 'project_help', 1500);
  job('Fix login bug in my Flask project', 'Sessions are not persisting after login. I will share the repo. Need a walkthrough of the fix too.', 'Bug Fixing', 'project_help', 600);
}
console.log('Seeded. Log in with admin@demo.test / asha@demo.test / ravi@demo.test / meera@demo.test, password: password123');

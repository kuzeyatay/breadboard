import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { mailPreview, recallTopics, taskEvidence } from '../src/lib/recommendations/source-context.ts';
import { activityRecommendationEvidence } from '../src/lib/recommendations/activity-context.ts';

test('long previews keep the request at the end and expose only bounded document metadata', () => {
  const notice = mailPreview('Funding update. ' + 'Background information. '.repeat(39) + 'Send feedback before Friday.', [
    'logo.png', 'launch milestones.pdf', 'launch milestones.pdf', 'budget.xlsx', '../private.pdf',
    'passwords.docx', 'a'.repeat(130) + '.pdf', 'tracking.js', 'survey.csv', 'overflow.pdf',
  ]);
  assert.deepEqual(notice.attachmentNames, ['launch milestones.pdf', 'budget.xlsx', 'survey.csv']);
  assert.match(notice.summary, /^Funding update.* … .*Send feedback before Friday.*launch milestones.pdf/);
  assert.ok(notice.summary.length <= 800);
  assert.equal(mailPreview('Your verification code is 54321', ['setup.pdf']), null);
});

test('upcoming and recently edited work survives stale tasks, job records and old comments', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE plan_projects(id INTEGER,user_id INTEGER,name TEXT,archived INTEGER);
    CREATE TABLE plan_tasks(id INTEGER,user_id INTEGER,project_id INTEGER,title TEXT,description TEXT,
      source TEXT,due_date TEXT,completed_at TEXT,updated_at TEXT);
    CREATE TABLE plan_task_comments(id INTEGER,task_id INTEGER,user_id INTEGER,author TEXT,content TEXT);
    INSERT INTO plan_projects VALUES(1,1,'Robotics',0);
    INSERT INTO plan_tasks VALUES
      (1,1,1,'Write encoder calibration report','Trace drift','manual','2026-12-15',NULL,'2026-09-10'),
      (2,1,1,'Fix balancing script','Unstable output','assistant',NULL,NULL,'2026-12-11'),
      (3,1,1,'Renew account','','manual','2026-01-01',NULL,'2026-01-01'),
      (4,1,1,'Automated recap','','agent_run','2026-12-13',NULL,'2026-12-11'),
      (5,1,1,'Parts check','','schedule','2026-12-13',NULL,'2026-12-11');
    INSERT INTO plan_task_comments VALUES
      (1,1,1,'user','Old advice'),(2,1,1,'user','Compare firmware versions.'),
      (3,1,1,'assistant','Agent guess'),(4,1,2,'user','Different account');`);
  const work = taskEvidence(db, 1, '2026-12-12');
  assert.deepEqual(work.map(item => item.id), ['task:1', 'task:2']);
  assert.match(work[0].summary, /Due 2026-12-15.*Compare firmware versions/);
  assert.doesNotMatch(JSON.stringify(work), /Old advice|Agent guess|Different account/);
});

test('targeted Recall uses a distinctive event and project without spending both searches on one series', () => {
  const schedule = ['Lunch', '5EWD0 lab', '5EWD0 tutorial', 'Delft trip'].map(title =>
    ({ title, source:'calendar', calendar:{kind:'event', status:'upcoming'} }));
  const work = [{ source:'chat', title:'Firmware options' }, { source:'task', title:'Prepare encoder calibration' }];
  assert.deepEqual(recallTopics(undefined, schedule, work), ['5ewd0', 'encoder calibration']);
  assert.deepEqual(recallTopics('Circuit measurements', schedule, work), ['Circuit measurements', '5ewd0']);
});

test('a possible decision stays distinct from a confirmed one and preserves its constraint', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE durable_memories(id INTEGER, user_id INTEGER, content TEXT, kind TEXT, scope TEXT,
    state TEXT, confidence REAL, created_at TEXT DEFAULT (datetime('now')), last_confirmed_at TEXT);`);
  const statement = db.prepare("INSERT INTO durable_memories(id,user_id,content,kind,scope,state,confidence) VALUES(?,1,?,'decision','global',?,0.8)");
  statement.run(1, 'Select the STM32 device. ' + 'Details. '.repeat(15) + 'Maximum current is 120 mA.', 'confirmed');
  statement.run(2, 'Possibly switch sensors', 'candidate');
  const memories = activityRecommendationEvidence(db, 1, false, {tasks:false});
  assert.match(memories[0].summary, /Remembered decision.*120 mA/);
  assert.match(memories[1].summary, /^Unconfirmed decision/);
  assert.deepEqual(activityRecommendationEvidence(db, 1, false, {memory:false,tasks:false}), []);
});

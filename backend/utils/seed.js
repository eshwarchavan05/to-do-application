// Seeds a demo user, project and a handful of tasks.
// Usage: npm run seed   (uses MONGODB_URI from .env)
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Project = require('../models/Project');
const Task = require('../models/Task');

const DEMO_EMAIL = 'demo@taskmaster.dev';

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);

  const old = await User.findOne({ email: DEMO_EMAIL });
  if (old) {
    const projects = await Project.find({ owner: old._id }).select('_id');
    await Task.deleteMany({ project: { $in: projects.map(p => p._id) } });
    await Project.deleteMany({ owner: old._id });
    await old.deleteOne();
  }

  const user = await User.create({ name: 'Demo User', email: DEMO_EMAIL, password: 'demo123' });
  const project = await Project.create({
    name: 'Semester Planner',
    description: 'Assignments, labs and exam prep',
    owner: user._id,
    members: [{ user: user._id, role: 'admin' }],
  });

  const tasks = [
    { title: 'Finish DBMS lab record', status: 'in-progress', priority: 'high' },
    { title: 'Revise OS scheduling algorithms', status: 'todo', priority: 'medium' },
    { title: 'Submit mini project synopsis', status: 'review', priority: 'critical' },
    { title: 'Read chapter 4 of CN', status: 'backlog', priority: 'low' },
    { title: 'Register for hackathon', status: 'done', priority: 'medium' },
  ];

  await Task.insertMany(tasks.map((t, i) => ({
    ...t, columnId: t.status, order: i, project: project._id, creator: user._id,
  })));
  await Project.findByIdAndUpdate(project._id, {
    taskCount: tasks.length,
    completedCount: tasks.filter(t => t.status === 'done').length,
  });

  console.log(`Seeded: ${DEMO_EMAIL} / demo123`);
  await mongoose.disconnect();
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

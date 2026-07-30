const router = require('express').Router();
const mongoose = require('mongoose');
const Task = require('../models/Task');
const Project = require('../models/Project');
const Activity = require('../models/Activity');
const Notification = require('../models/Notification');
const { body, validationResult } = require('express-validator');
const { protect, requireProjectRole } = require('../middleware/auth');

router.use(protect);

// broadcast to everyone viewing the project board
const emitToProject = (req, projectId, event, payload) => {
  const io = req.app.get('io');
  if (io) io.to(`project:${projectId}`).emit(event, payload);
};

// GET tasks for a project
router.get('/project/:projectId', async (req, res, next) => {
  try {
    const { status, priority, assignee, search, page = 1, limit = 100 } = req.query;
    const filter = { project: req.params.projectId, isArchived: false };
    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (assignee) filter.assignees = assignee;
    if (search) filter.$text = { $search: search };

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const perPage = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);

    const [tasks, total] = await Promise.all([
      Task.find(filter)
        .populate('assignees', 'name avatar email')
        .populate('creator', 'name avatar')
        .populate('comments.user', 'name avatar')
        .sort({ order: 1, createdAt: -1 })
        .skip((pageNum - 1) * perPage)
        .limit(perPage),
      Task.countDocuments(filter),
    ]);

    res.json({ success: true, tasks, total, page: pageNum, pages: Math.ceil(total / perPage) });
  } catch (err) { next(err); }
});

// GET single task
router.get('/:id', async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id)
      .populate('assignees', 'name avatar email')
      .populate('creator', 'name avatar')
      .populate('comments.user', 'name avatar')
      .populate('timeEntries.user', 'name avatar')
      .populate('dependencies', 'title status priority');
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    res.json({ success: true, task });
  } catch (err) { next(err); }
});

// POST create task
router.post('/', [
  body('project').isMongoId().withMessage('Valid project id required'),
  body('title').trim().notEmpty().withMessage('Title required').isLength({ max: 200 }),
  body('priority').optional().isIn(['critical', 'high', 'medium', 'low']),
  body('status').optional().isIn(['backlog', 'todo', 'in-progress', 'review', 'done']),
], async (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
  next();
}, requireProjectRole('admin', 'member'), async (req, res, next) => {
  try {
    const { project, title, description, status, priority, columnId, dueDate, startDate, assignees, tags, estimatedHours } = req.body;
    const lastTask = await Task.findOne({ project, columnId }).sort('-order');
    const task = await Task.create({
      project, title, description, status: status || 'todo',
      priority: priority || 'medium',
      columnId: columnId || status || 'todo',
      dueDate, startDate, estimatedHours,
      assignees: assignees || [],
      tags: tags || [],
      creator: req.user._id,
      order: lastTask ? lastTask.order + 1 : 0,
    });

    await Task.populate(task, [
      { path: 'assignees', select: 'name avatar email' },
      { path: 'creator', select: 'name avatar' },
    ]);

    // Update project task count
    await Project.findByIdAndUpdate(project, { $inc: { taskCount: 1 } });

    // Notify assignees
    if (assignees?.length) {
      const notifs = assignees
        .filter(id => id.toString() !== req.user._id.toString())
        .map(userId => ({
          user: userId, type: 'task_assigned',
          title: 'Task Assigned', message: `${req.user.name} assigned you "${title}"`,
          link: `/tasks/${task._id}`, data: { taskId: task._id },
        }));
      if (notifs.length) await Notification.insertMany(notifs);
    }

    await Activity.create({
      project, user: req.user._id, action: 'created',
      targetType: 'task', targetId: task._id, targetTitle: title,
    });

    emitToProject(req, project, 'task:created', task);

    res.status(201).json({ success: true, task });
  } catch (err) { next(err); }
});

// PUT update task
router.put('/:id', async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    const wasDone = task.status === 'done';

    const allowedFields = ['title', 'description', 'status', 'priority', 'columnId', 'dueDate',
      'startDate', 'assignees', 'tags', 'estimatedHours', 'progress', 'order', 'customFields'];

    allowedFields.forEach(f => { if (req.body[f] !== undefined) task[f] = req.body[f]; });

    // Sync columnId and status
    if (req.body.status) task.columnId = req.body.status;
    if (req.body.columnId) task.status = req.body.columnId;

    await task.save();
    await task.populate([
      { path: 'assignees', select: 'name avatar email' },
      { path: 'creator', select: 'name avatar' },
      { path: 'comments.user', select: 'name avatar' },
    ]);

    // keep completedCount in sync only when the task actually crosses the done boundary
    const isDone = task.status === 'done';
    if (isDone !== wasDone) {
      await Project.findByIdAndUpdate(task.project, { $inc: { completedCount: isDone ? 1 : -1 } });
    }

    await Activity.create({
      project: task.project, user: req.user._id, action: 'updated',
      targetType: 'task', targetId: task._id, targetTitle: task.title,
      metadata: { changes: Object.keys(req.body) },
    });

    emitToProject(req, task.project, 'task:updated', task);

    res.json({ success: true, task });
  } catch (err) { next(err); }
});

// PATCH reorder tasks (Kanban drag-drop)
router.patch('/reorder', async (req, res, next) => {
  try {
    const { updates } = req.body; // [{ id, columnId, order }]
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, message: 'updates must be a non-empty array' });
    }
    const bad = updates.find(u => !mongoose.isValidObjectId(u.id) || typeof u.order !== 'number' || !u.columnId);
    if (bad) return res.status(400).json({ success: false, message: 'Each update needs id, columnId and numeric order' });

    // dragging across the "done" column should move completedCount too
    const before = await Task.find({ _id: { $in: updates.map(u => u.id) } }).select('status project');
    const doneDelta = {};
    for (const t of before) {
      const next = updates.find(u => u.id === t._id.toString());
      const delta = (next.columnId === 'done') - (t.status === 'done');
      if (delta) doneDelta[t.project] = (doneDelta[t.project] || 0) + delta;
    }

    const bulkOps = updates.map(({ id, columnId, order }) => ({
      updateOne: {
        filter: { _id: id },
        update: { $set: { columnId, status: columnId, order } },
      },
    }));
    await Task.bulkWrite(bulkOps);
    await Promise.all(Object.entries(doneDelta).map(([projectId, n]) =>
      Project.findByIdAndUpdate(projectId, { $inc: { completedCount: n } })));

    if (req.app.get('io') && updates[0]) {
      const task = await Task.findById(updates[0].id);
      req.app.get('io').to(`project:${task?.project}`).emit('tasks:reordered', updates);
    }

    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST add subtask
router.post('/:id/subtasks', [
  body('title').trim().notEmpty().withMessage('Subtask title required'),
], async (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    task.subtasks.push({ title: req.body.title });
    await task.save();
    emitToProject(req, task.project, 'task:updated', task);
    res.json({ success: true, subtasks: task.subtasks });
  } catch (err) { next(err); }
});

// PATCH toggle subtask
router.patch('/:id/subtasks/:subtaskId', async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    const subtask = task.subtasks.id(req.params.subtaskId);
    if (!subtask) return res.status(404).json({ success: false, message: 'Subtask not found' });
    subtask.completed = !subtask.completed;
    subtask.completedAt = subtask.completed ? new Date() : null;
    await task.save();
    emitToProject(req, task.project, 'task:updated', task);
    res.json({ success: true, subtasks: task.subtasks, progress: task.progress });
  } catch (err) { next(err); }
});

// POST add comment
router.post('/:id/comments', [
  body('text').trim().notEmpty().withMessage('Comment cannot be empty')
    .isLength({ max: 2000 }).withMessage('Comment is too long'),
], async (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ success: false, message: errors.array()[0].msg });
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    task.comments.push({ user: req.user._id, text: req.body.text });
    await task.save();
    await task.populate('comments.user', 'name avatar');

    await Activity.create({
      project: task.project, user: req.user._id, action: 'commented',
      targetType: 'task', targetId: task._id, targetTitle: task.title,
    });

    emitToProject(req, task.project, 'task:updated', task);

    res.json({ success: true, comments: task.comments });
  } catch (err) { next(err); }
});

// POST start time tracking
router.post('/:id/time/start', async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    const running = task.timeEntries.find(e => !e.endTime && e.user?.toString() === req.user._id.toString());
    if (running) return res.status(409).json({ success: false, message: 'Timer already running', entry: running });
    task.timeEntries.push({ user: req.user._id, startTime: new Date(), note: req.body.note });
    await task.save();
    res.json({ success: true, entry: task.timeEntries[task.timeEntries.length - 1] });
  } catch (err) { next(err); }
});

// PATCH stop time tracking
router.patch('/:id/time/:entryId/stop', async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    const entry = task.timeEntries.id(req.params.entryId);
    if (!entry) return res.status(404).json({ success: false, message: 'Time entry not found' });
    if (entry.endTime) return res.status(400).json({ success: false, message: 'Timer already stopped' });
    if (entry.user?.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'You can only stop your own timer' });
    }
    entry.endTime = new Date();
    entry.duration = Math.round((entry.endTime - entry.startTime) / 60000);
    task.totalTimeLogged = task.timeEntries.reduce((sum, e) => sum + (e.duration || 0), 0);
    await task.save();
    res.json({ success: true, entry, totalTimeLogged: task.totalTimeLogged });
  } catch (err) { next(err); }
});

// DELETE task
router.delete('/:id', async (req, res, next) => {
  try {
    const task = await Task.findByIdAndDelete(req.params.id);
    if (!task) return res.status(404).json({ success: false, message: 'Task not found' });
    await Project.findByIdAndUpdate(task.project, {
      $inc: { taskCount: -1, completedCount: task.status === 'done' ? -1 : 0 },
    });
    await Activity.create({
      project: task.project, user: req.user._id, action: 'deleted',
      targetType: 'task', targetTitle: task.title,
    });
    emitToProject(req, task.project, 'task:deleted', { taskId: task._id });
    res.json({ success: true, message: 'Task deleted' });
  } catch (err) { next(err); }
});

module.exports = router;

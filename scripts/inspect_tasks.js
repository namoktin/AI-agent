const fs = require('fs');
const path = require('path');

const taskIdPrefix = process.argv[2] || '7673d772';
const tasks = JSON.parse(fs.readFileSync(path.join(__dirname, '../benchmarks/gaia/data/tasks_for_agent.json'), 'utf8'));
const gt = JSON.parse(fs.readFileSync(path.join(__dirname, '../benchmarks/gaia/data/ground_truth_evaluator.json'), 'utf8'));

const t = tasks.find(x => x.task_id.startsWith(taskIdPrefix));
if (!t) {
    console.log(`Task ${taskIdPrefix} not found`);
    process.exit(1);
}

const g = gt[t.task_id] || {};

console.log('=== TASK ===');
console.log('ID:', t.task_id);
console.log('Question:', t.question);
console.log('File:', t.file_name);
console.log('GT Final Answer:', g.final_answer);

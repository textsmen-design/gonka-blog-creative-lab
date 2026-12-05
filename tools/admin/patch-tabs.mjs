import fs from 'fs';
let appJs = fs.readFileSync('tools/admin/ui/app.js', 'utf8');

// 1. Add to PROJECT_TAB_IDS
appJs = appJs.replace(
  "const PROJECT_TAB_IDS = ['slots', 'landings', 'trackers', 'bots'];",
  "const PROJECT_TAB_IDS = ['slots', 'landings', 'trackers', 'bots', 'videos'];"
);

// 2. Add to PROJECT_TABS in render()
appJs = appJs.replace(
  "const PROJECT_TABS = ['landings', 'trackers', 'bots'];",
  "const PROJECT_TABS = ['landings', 'trackers', 'bots', 'videos'];"
);

// 3. Add isVideos to updateToolbar and handle status text
appJs = appJs.replace(
  "const isBots = state.tab === 'bots';",
  "const isBots = state.tab === 'bots';\n    const isVideos = state.tab === 'videos';"
);

const oldStatus = `} else if (isBots) {
      const count = state.work?.projects?.bots?.length || 0;
      $('#status').textContent = \`Боты (\${count} проектов) · projects.json · \${short(state.etags?.projects)}\`;
    } else if (!isHistory) {`;

const newStatus = `} else if (isBots) {
      const count = state.work?.projects?.bots?.length || 0;
      $('#status').textContent = \`Боты (\${count} проектов) · projects.json · \${short(state.etags?.projects)}\`;
    } else if (isVideos) {
      const count = state.work?.projects?.videos?.length || 0;
      $('#status').textContent = \`Киноплёнка (\${count} видео) · projects.json · \${short(state.etags?.projects)}\`;
    } else if (!isHistory) {`;

appJs = appJs.replace(oldStatus, newStatus);

fs.writeFileSync('tools/admin/ui/app.js', appJs);

document.addEventListener('DOMContentLoaded', () => {
    initializeDashboard();
    initializeSettingsForm();
    if (window.SETUP_REQUIRED) {
        openTab(null, 'tab-settings');
    }
});

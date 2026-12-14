// Roles and permission keys. The same file is used by the server (every route checks it) and the browser (menus and
// buttons). Only the super admin creates users and sets their role and permissions.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.Perms = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Strict by default: a cashier starts with New sale only (their own bills). Everything sensitive (udhaar ledger and
    // balances, cost prices and profit, stock editing, godowns, purchases, vendors, export, reports, settings, users) is
    // off until the admin ticks it for that user. Editing or cancelling a bill without the key asks for the admin's
    // password at the counter (an approval, written to the audit log).
    const GROUPS = [
        { id: 'SALES', label: 'Sales', keys: [['sales.create', 'New sale (own sales)'], ['sales.view', "View all users' sales"], ['sales.edit', 'Edit sales'], ['sales.cancel', 'Cancel / delete sales'], ['sales.delete', 'Returns & refunds']] },
        { id: 'INVENTORY', label: 'Inventory', keys: [['inventory.add', 'Add products'], ['inventory.edit', 'Stock edit & adjustment'], ['godowns.manage', 'Godown management'], ['cost.view', 'View cost price & profit']] },
        { id: 'PURCHASING', label: 'Purchasing & Parties', keys: [['purchases.manage', 'Purchase entry'], ['vendors.manage', 'Vendor details'], ['parties.manage', 'Customers']] },
        { id: 'FINANCE', label: 'Khata & Finance', keys: [['khata.view', 'Udhar ledger & customer balances'], ['finance.manage', 'Payments, banks, expenses']] },
        { id: 'HRM', label: 'HRM & Payroll', keys: [['hrm.manage', 'Manage']] },
        { id: 'REPORTS', label: 'Reports', keys: [['reports.view', 'View reports'], ['data.export', 'CSV / Excel / PDF export']] },
        { id: 'SETTINGS', label: 'Administration', keys: [['settings.manage', 'Settings'], ['users.manage', 'User management']] },
    ];
    const ALL = GROUPS.flatMap(g => g.keys.map(k => k[0]));
    const ROLES = ['OWNER', 'MANAGER', 'CASHIER'];
    const ROLE_LABEL = { SUPER_ADMIN: 'Super Admin', OWNER: 'Owner', MANAGER: 'Manager', CASHIER: 'Cashier' };
    // what a new user of that role starts with (the admin can change each one)
    const PRESETS = {
        OWNER: ALL,
        MANAGER: ALL.filter(k => k !== 'settings.manage' && k !== 'users.manage'),
        CASHIER: ['sales.create'], // sale, billing and their own bills only
    };

    const clean = list => ALL.filter(k => (Array.isArray(list) ? list : []).includes(k));
    const parse = s => { try { return clean(JSON.parse(s || '[]')); } catch { return []; } };
    // An owner always has everything; the others have what is ticked
    const has = (user, key) => !!user && (user.role === 'OWNER' || (user.permissions || []).includes(key));

    return { GROUPS, ALL, ROLES, ROLE_LABEL, PRESETS, clean, parse, has };
});

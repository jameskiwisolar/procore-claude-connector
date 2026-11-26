/** Fixture data modelled on Kiwi Solar's real IDs (plan §13). Names and amounts are made up. */
export const COMPANY_ID = 598134325732609;
export const OTHER_COMPANY_ID = 111;
export const WAITOKI_ID = 598134326588049;
export const OTHER_PROJECT_ID = 598134326500001;
export const BUDGET_VIEW_ID = 598134325757096;

export const USERS = {
  james: { id: 1001, login: "james@kiwisolar.co.nz", name: "James Hammond", role: "admin" },
  brandon: { id: 1002, login: "brandon@kiwisolar.co.nz", name: "Brandon Pm", role: "pm" },
  outsider: { id: 2001, login: "someone@othercontractor.co.nz", name: "Outside User", role: "admin" },
} as const;
export type MockUserKey = keyof typeof USERS;

export const companies = [
  { id: COMPANY_ID, name: "Kiwi Solar Limited", is_active: true, my_company: true },
  { id: OTHER_COMPANY_ID, name: "Some Other Co", is_active: true },
];

export const projects = [
  {
    id: WAITOKI_ID,
    project_number: "805",
    name: "Waitoki Solar Farm",
    display_name: "805 - Waitoki Solar Farm",
    active: true,
    city: "Waitoki",
    state_code: "AUK",
    start_date: "2026-03-02",
    completion_date: "2027-06-30",
    project_stage: { id: 3, name: "Course of Construction" },
  },
  {
    id: OTHER_PROJECT_ID,
    project_number: "790",
    name: "Kaitaia Rooftop Array",
    display_name: "790 - Kaitaia Rooftop Array",
    active: false,
    city: "Kaitaia",
    start_date: "2025-01-10",
    completion_date: "2025-09-30",
    project_stage: { id: 5, name: "Post-Construction" },
  },
];

const person = (u: { id: number; login: string; name: string }) => ({ id: u.id, name: u.name, login: u.login });

export const rfis = [
  {
    id: 501,
    number: "12",
    full_number: "RFI-012",
    subject: "Pile embedment depth at array block C",
    status: "open",
    due_date: "2026-11-10",
    ball_in_court: person(USERS.brandon),
    ball_in_courts: [person(USERS.brandon)],
    assignees: [{ ...person(USERS.brandon), response_required: true }],
    rfi_manager: person(USERS.james),
    created_by: person(USERS.james),
    created_at: "2026-11-01T02:00:00Z",
    cost_impact: { status: "tbd", value: null },
    schedule_impact: { status: "yes_known", value: 3 },
    questions: [
      {
        id: 1,
        plain_text_body: "Geotech report suggests refusal at 1.8m in block C. Confirm minimum embedment.",
        created_by: "James Hammond",
        question_date: "2026-11-01",
        attachments: [{ id: 9, name: "geotech-blockC.pdf", url: "https://storage.procore.test/geotech.pdf?sig=abc" }],
        answers: [
          { id: 2, official: false, plain_text_body: "Checking with engineer.", created_by: "Brandon Pm", answer_date: "2026-11-02", attachments: [] },
        ],
      },
    ],
    distribution_list: [person(USERS.james), person(USERS.brandon)],
  },
  {
    id: 502,
    number: "13",
    full_number: "RFI-013",
    subject: "Inverter pad location",
    status: "open",
    due_date: "2099-01-01",
    ball_in_court: person(USERS.james),
    ball_in_courts: [person(USERS.james)],
    assignees: [person(USERS.james)],
    created_by: person(USERS.brandon),
    created_at: "2026-11-05T02:00:00Z",
    cost_impact: { status: "no_impact", value: null },
    schedule_impact: { status: "no_impact", value: null },
    questions: [],
    distribution_list: [],
  },
  {
    id: 503,
    number: "9",
    full_number: "RFI-009",
    subject: "Fence line setback",
    status: "closed",
    due_date: "2026-08-01",
    ball_in_court: null,
    ball_in_courts: [],
    assignees: [],
    created_by: person(USERS.james),
    created_at: "2026-07-20T02:00:00Z",
    questions: [],
    distribution_list: [],
  },
];

export const submittals = [
  {
    id: 701,
    number: "26 05 00-1",
    formatted_number: "26 05 00-1",
    revision: "0",
    title: "PV module datasheets",
    type: { id: 1, name: "Product Data" },
    status: { id: 11, name: "Open", status: "Open" },
    ball_in_court: [{ id: USERS.james.id, name: USERS.james.name }],
    submittal_manager: { id: USERS.brandon.id, name: USERS.brandon.name },
    due_date: "2026-11-25",
    required_on_site_date: "2027-01-15",
    submittal_package: { id: 3, number: "26", title: "Electrical" },
    approvers: [
      { user: { id: USERS.james.id, name: USERS.james.name }, approver_type: "Approver", response: { name: "Pending" }, due_date: "2026-11-25", workflow_group_number: 1 },
    ],
    attachments: [{ id: 4, name: "modules.pdf", url: "https://storage.procore.test/modules.pdf" }],
  },
  {
    id: 702,
    number: "26 05 00-2",
    revision: "1",
    title: "Inverter shop drawings",
    type: { id: 2, name: "Shop Drawing" },
    status: { id: 12, name: "Approved", status: "Closed" },
    ball_in_court: [],
    submittal_manager: { id: USERS.brandon.id, name: USERS.brandon.name },
    due_date: "2026-10-01",
    approvers: [],
  },
];

export const budgetViews = [
  { id: 42, name: "Cost to Complete" },
  { id: BUDGET_VIEW_ID, name: "Procore Standard Budget" },
];

export const budgetColumns = [
  { id: 1, name: "Original Budget Amount" },
  { id: 2, name: "Approved COs" },
  { id: 3, name: "Revised Budget" },
  { id: 4, name: "Committed Costs" },
  { id: 5, name: "Projected Over Under" },
];

export const budgetRows = [
  {
    id: 1,
    cost_code: { id: 10, full_code: "01-100", name: "General Requirements" },
    category: { id: 1, name: "Labour" },
    original_budget_amount: "120000.00",
    budget_modifications: "0.0",
    approved_cos: "5000.00",
    revised_budget: "125000.00",
    committed_costs: "90000.50",
    projected_over_under: "-2500.00",
    budget_forecast: { amount: "127500.00" },
  },
  {
    id: 2,
    cost_code: { id: 11, full_code: "26-050", name: "Electrical" },
    category: { id: 2, name: "Subcontract" },
    original_budget_amount: "2500000.00",
    budget_modifications: "0.0",
    approved_cos: "0",
    revised_budget: "2500000.00",
    committed_costs: "2300000.00",
    projected_over_under: "1000.25",
    budget_forecast: { amount: "2499000.00" },
  },
];

export const workOrders = [
  {
    id: 801,
    number: "SC-001",
    title: "Piling subcontract",
    vendor: { id: 5, name: "Northland Piling Ltd" },
    status: "Approved",
    executed: true,
    grand_total: "850000.00",
    approved_change_orders: "25000.00",
    pending_change_orders: "10000.00",
    revised_contract: "875000.00",
    total_requisitions_amount: "400000.00",
    total_payments: "380000.00",
    percentage_paid: "43.43",
    retainage_percent: "10.0",
    remaining_balance_outstanding: "495000.00",
  },
];

export const purchaseOrders = [
  {
    id: 802,
    number: "PO-014",
    title: "PV modules",
    vendor: { id: 6, name: "Sunpower Supplies NZ" },
    status: "Approved",
    executed: true,
    grand_total: "1200000.00",
    approved_change_orders: "0",
    pending_change_orders: "0",
    revised_contract: "1200000.00",
    total_payments: "600000.00",
    remaining_balance_outstanding: "600000.00",
  },
];

export const commitmentChangeOrders = [
  { id: 901, number: "001", title: "Extra piles block C", status: "approved", executed: true, grand_total: "25000.00", contract_id: 801, due_date: "2026-10-01" },
  { id: 902, number: "002", title: "Rock drilling", status: "pending", executed: false, grand_total: "10000.00", contract_id: 801 },
];
export const primeChangeOrders = [{ id: 951, number: "PCCO-1", title: "Client-added fencing", status: "approved", grand_total: "15000.00", contract_id: 1 }];

/** Daily logs: dates are spread over a week. Procore returns only "today" if no date params are sent. */
export const manpowerLogs = [
  { id: 1, date: "2026-11-16", num_workers: 6, num_hours: "8.0", man_hours: "48.0", vendor: { id: 5, name: "Northland Piling Ltd" }, location: { id: 1, node_name: "Block C" }, notes: "Piling rig 2", status: "approved" },
  { id: 2, date: "2026-11-17", num_workers: 4, num_hours: "10.0", man_hours: "40.0", vendor: { id: 5, name: "Northland Piling Ltd" }, notes: "", status: "approved" },
  { id: 3, date: "2026-11-17", num_workers: 3, num_hours: "8.0", man_hours: "24.0", vendor: { id: 7, name: "Kiwi Solar Limited" }, status: "pending" },
  { id: 4, date: "2026-11-20", num_workers: 2, num_hours: "8.0", man_hours: "16.0", vendor: { id: 7, name: "Kiwi Solar Limited" }, status: "approved" },
];
export const notesLogs = [
  { id: 11, date: "2026-11-17", comment: "Rain stopped piling at 2pm", created_by: { id: 1001, name: "James Hammond" }, location: null },
];
export const weatherLogs = [{ id: 21, date: "2026-11-17", sky: "Overcast", temperature_avg: 17, precipitation: "Rain" }];

export const projectUsers = [
  { id: USERS.james.id, name: USERS.james.name, email_address: USERS.james.login, job_title: "Finance & Operations Director", vendor: { id: 7, name: "Kiwi Solar Limited" }, permission_template: { id: 1, name: "Admin" }, is_employee: true, is_active: true, last_login_at: "2026-11-19T20:00:00Z" },
  { id: USERS.brandon.id, name: USERS.brandon.name, email_address: USERS.brandon.login, job_title: "Project Manager", vendor: { id: 7, name: "Kiwi Solar Limited" }, permission_template: { id: 2, name: "Project Manager" }, is_employee: true, is_active: true },
];

export const rootFolder = {
  id: 3001,
  name: "Documents",
  name_with_path: "Documents",
  parent_id: null,
  folders: [{ id: 3002, name: "Drawings", updated_at: "2026-11-01T00:00:00Z", private: false, has_children: false }],
  files: [{ id: 4001, name: "Site induction.pdf", size: 120334, updated_at: "2026-10-01T00:00:00Z", private: false, file_type: "pdf" }],
};
export const drawingsFolder = { id: 3002, name: "Drawings", name_with_path: "Documents/Drawings", parent_id: 3001, folders: [], files: [] };
export const file4001 = {
  id: 4001,
  name: "Site induction.pdf",
  name_with_path: "Documents/Site induction.pdf",
  size: 120334,
  private: false,
  updated_at: "2026-10-01T00:00:00Z",
  file_versions: [
    { id: 1, number: 1, size: 100000, created_at: "2026-09-01T00:00:00Z", created_by: { id: 1001, name: "James Hammond" }, url: "https://storage.procore.test/v1?sig=1" },
    { id: 2, number: 2, size: 120334, created_at: "2026-10-01T00:00:00Z", created_by: { id: 1002, name: "Brandon Pm" }, url: "https://storage.procore.test/v2?sig=2" },
  ],
};

import mongoose from 'mongoose';

const { Schema } = mongoose;
const options = { timestamps: true, versionKey: false };
const text = (maxlength, required = false) => ({ type: String, trim: true, maxlength, required });
const integer = (min, max, value) => ({ type: Number, min, max, default: value, validate: Number.isSafeInteger });
const ref = name => ({ type: Schema.Types.ObjectId, ref: name });
const phone = { ...text(16, true), match: /^\+[1-9]\d{7,14}$/ };
export const leadStatuses = ['new', 'interested', 'not_interested', 'callback_requested', 'transferred', 'converted', 'do_not_call'];
export const finalStatuses = ['connected', 'no_answer', 'busy', 'failed'];

const shopifyCheckout = new Schema({
  checkoutId: { type: String, required: true }, checkoutName: text(80),
  createdAt: { type: Date, required: true }, updatedAt: { type: Date, required: true },
  products: [String], recoveredAt: Date,
}, { _id: false });

const lead = new Schema({
  name: text(100, true),
  phone: { ...phone, unique: true, immutable: true },
  email: text(254),
  notes: text(2000),
  consent: { type: Boolean, default: false },
  consentAt: Date,
  consentSource: text(200),
  voiceConsentCheckoutId: String,
  shopify: shopifyCheckout,
  dnd: { type: Boolean, default: false },
  status: { type: String, enum: leadStatuses, default: 'new' },
  lastContactedAt: Date,
  callbackAt: Date,
  archived: { type: Boolean, default: false },
}, options);
lead.index({ archived: 1, status: 1, updatedAt: -1 });
lead.index({ archived: 1, createdAt: -1, _id: -1 });
lead.index({ archived: 1, callbackAt: 1 });
lead.index({ 'shopify.checkoutId': 1 }, { unique: true, sparse: true });
lead.index({ archived: 1, 'shopify.createdAt': -1, _id: -1 }, {
  partialFilterExpression: { 'shopify.checkoutId': { $exists: true } },
});

const agent = new Schema({
  name: text(100, true), appId: text(160, true), appVersion: integer(1, 1_000_000_000, 1),
  connectionId: text(160, true), phone, language: { type: String, enum: ['English', 'Hindi', 'Hinglish'], required: true },
  description: text(800), active: { type: Boolean, default: true },
  transferMode: { type: String, enum: ['none', 'fixed', 'dynamic'], default: 'none' },
  managedApproved: { type: Boolean, default: false },
  checkoutFlowApproved: { type: Boolean, default: false },
  sendLeadVariables: { type: Boolean, default: false },
  archived: { type: Boolean, default: false },
}, options);
agent.index({ appId: 1, appVersion: 1, connectionId: 1, phone: 1 }, { unique: true, partialFilterExpression: { archived: false } });

const human = new Schema({
  name: text(100, true),
  phone: { ...phone, unique: true },
  verified: { type: Boolean, default: false },
  availability: { type: String, enum: ['available', 'offline', 'busy'], default: 'offline' },
  heldFor: { ...ref('Call'), unique: true, sparse: true },
  archived: { type: Boolean, default: false },
}, options);
human.index({ archived: 1, availability: 1, verified: 1, updatedAt: 1 });

const settings = new Schema({
  _id: { type: String, default: 'workspace' },
  mode: { type: String, required: true, enum: ['live'], immutable: true },
  dailyBudgetPaise: integer(1, 100_000_000, 50_000),
  maxConcurrent: integer(1, 4, 1),
  reserveAiSeconds: integer(60, 3600, 300),
  reserveHumanSeconds: integer(60, 14400, 900),
  stopCalls: { type: Boolean, default: false },
  approvedCompliance: { type: Boolean, default: false },
  shopifyComplianceApproved: { type: Boolean, default: false },
}, options);

const turn = new Schema({ role: String, text: String }, { _id: false });
const leg = new Schema({
  status: { type: String, enum: finalStatuses }, to: String, seconds: Number,
  hasRecording: Boolean, transferId: String,
}, { _id: false });
const call = new Schema({
  requestId: { ...text(36, true), unique: true },
  activePhone: { type: String, unique: true, sparse: true },
  mode: { type: String, enum: ['live'], default: 'live', required: true },
  direction: { type: String, enum: ['inbound', 'outbound'], default: 'outbound' },
  deploymentId: text(200),
  leadId: ref('Lead'), agentId: ref('Agent'), employeeId: ref('HumanAgent'),
  shopifyCheckoutId: String,
  shopifyCheckoutName: text(80),
  customerName: text(100, true), phone, purpose: text(400, true),
  agentName: text(100, true), appId: text(160, true), appVersion: { type: Number, required: true },
  callerPhone: phone, connectionId: { ...text(160), required() { return this.direction !== 'inbound'; } },
  transferMode: { type: String, enum: ['none', 'fixed', 'dynamic'], required: true },
  fixedDestination: String,
  employeeName: String,
  status: { type: String, enum: ['submitting', 'submitted', 'unresolved', 'completed', ...finalStatuses], required: true },
  transferStatus: {
    type: String, enum: ['none', 'requested', 'reserved', 'unavailable', ...finalStatuses],
    default: 'none',
  },
  transferRequested: { type: Boolean, default: false },
  handoffChecked: Boolean,
  toolInteractionId: String,
  attemptId: { ...text(200), unique: true, sparse: true },
  interactionId: String,
  aiSeconds: Number,
  humanSeconds: Number,
  legs: { type: [leg], default: undefined },
  interest: { type: String, enum: ['interested', 'not_interested', 'unknown'], default: 'unknown' },
  callbackAt: Date,
  optedOut: Boolean,
  transcript: { type: [turn], default: undefined, select: false },
  transcriptKind: { type: String, enum: ['original', 'translated'], select: false },
  variables: Schema.Types.Mixed,
  aiRecording: Boolean,
  humanRecording: Boolean,
  recordingConsent: Boolean,
  failureReason: text(500),
  webhookHash: { type: String, select: false },
  toolHash: { type: String, select: false },
  pendingWebhook: { type: Schema.Types.Mixed, select: false },
  pricing: { agentPaise: Number, telephonyPaise: Number, forwardingPaise: Number },
  heldPaise: Number,
  costPaise: { type: Number, default: 0 },
  costComplete: { type: Boolean, default: false },
  nextCheckAt: Date,
  finishedAt: Date,
  numberReleasedAt: Date,
  numberReleasedBy: ref('User'),
  leadSyncAt: Date,
}, options);
call.index({ shopifyCheckoutId: 1, createdAt: -1 }, { sparse: true });
call.index({ mode: 1, createdAt: -1 });
call.index({ appId: 1, interactionId: 1 }, { unique: true, partialFilterExpression: { direction: 'inbound' }, name: 'unique_inbound_interaction' });
call.index({ mode: 1, nextCheckAt: 1 });
call.index({ employeeId: 1, createdAt: -1 });

export const Lead = mongoose.model('Lead', lead);
export const Agent = mongoose.model('Agent', agent);
export const HumanAgent = mongoose.model('HumanAgent', human);
export const Call = mongoose.model('Call', call);
export const Settings = mongoose.model('Settings', settings);

const batchItem = new Schema({
  leadId: { ...ref('Lead'), required: true }, shopifyCheckoutId: String,
  name: text(100, true), requestId: { type: String, required: true },
  result: { type: String, enum: ['requested', 'skipped', 'rejected', 'unconfirmed'] }, reason: text(500),
  callId: ref('Call'),
}, { _id: false });
const callBatch = new Schema({
  _id: String, active: Boolean, agentId: ref('Agent'), callerPhone: String,
  recordingConsent: { type: Boolean, default: false },
  status: { type: String, enum: ['running', 'paused', 'finished', 'stopped'], default: 'running' },
  items: [batchItem], cursor: { type: Number, default: 0 }, message: String,
}, options);
callBatch.index({ active: 1 }, { unique: true, partialFilterExpression: { active: true } });
callBatch.index({ createdAt: -1 });
export const CallBatch = mongoose.model('CallBatch', callBatch);

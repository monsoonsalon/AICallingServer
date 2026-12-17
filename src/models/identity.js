import mongoose from 'mongoose';

const { Schema } = mongoose;
const user = new Schema({
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  passwordHash: { type: String, required: true, select: false },
  sessionId: { type: String, select: false },
}, { timestamps: true, versionKey: false });

export const User = mongoose.model('User', user);

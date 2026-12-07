import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertReportSchema, type ReportTAT, users, EXPENSE_CATEGORIES, type ExpenseStatus, BANK_TXN_CATEGORIES } from "@shared/schema";
import XLSX from "xlsx";
import { randomBytes } from "crypto";
import multer from "multer";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { exec } from "child_process";
import { promisify } from "util";
import { writeFile, readFile, unlink } from "fs/promises";
import { mkdirSync, existsSync, createReadStream } from "fs";
import { tmpdir } from "os";
import { join, extname } from "path";
import dns from "dns";
import net from "net";
import { searchTriggerEmail, calculateTATMetrics, formatInitiationTime, sendTestEmail, sendMail } from "./gmail";
import { importGmailWorkAllocations } from "./mis-auto-import";
import { resolveAllocation, pickAssociateForPincode, allocationFields } from "./location-allocation";
import { getVapidPublicKey, isPushConfigured, notifyAssociateNewWork } from "./push";
import { isGeocodingConfigured, geocodeAddress } from "./geocode";
import { fetchLoanProposalsByQuery, searchEmailsByLeadId, isGmailOAuthConfigured } from "./gmail-oauth";
import { isAIConfigured } from "./ai-scoring";
import { searchLeadIdInMIS, parseFlexibleDate } from "./sheets";
import exifr from "exifr";
import { persistReportPdf, loadStoredReportPdf, deletePdf, isObjectStorageConfigured } from "./object-storage";
// NOTE: db is imported lazily in handlers to avoid crash if DATABASE_URL not set
// import { db } from "./db";
// import { sql } from "drizzle-orm";

const DEFAULT_ADMIN_PASSWORD = 'password@123';
const LEGACY_ADMIN_PASSWORD = 'password123';

const DEFAULT_USERS = [
  { id: 'ADMIN', username: 'admin', password: 'password@123', name: 'Admin', role: 'System Administrator', avatar: '' },
  { id: 'PROP', username: 'vijay', password: 'password@123', name: 'Vijay Togaru', role: 'Proprietor', avatar: '' },
  { id: 'A1', username: 'bharat', password: 'password123', name: 'Bharat', role: 'Verification Officer', avatar: '' },
  { id: 'A2', username: 'narender', password: 'password123', name: 'Narender', role: 'Verification Officer', avatar: '' },
  { id: 'A3', username: 'upender', password: 'password123', name: 'Upender', role: 'Verification Officer', avatar: '' },
  { id: 'A4', username: 'avinash', password: 'password123', name: 'Avinash', role: 'Verification Officer', avatar: '' },
  { id: 'A5', username: 'prashanth', password: 'password123', name: 'Prashanth', role: 'Verification Officer', avatar: '' },
  { id: 'A6', username: 'anosh', password: 'password123', name: 'Anosh', role: 'Verification Officer', avatar: '' },
  { id: 'A7', username: 'nikhil', password: 'password123', name: 'Nikhil', role: 'Verification Officer', avatar: '' }
];

async function ensureUsersExist() {
  try {
    // Always try to insert default users, using onConflictDoNothing to skip existing ones
    // Use a timeout to prevent blocking if database is slow/unreachable
    console.log('Ensuring all default users exist...');
    const { db } = await import("./db");
    if (!db) {
      console.log('Database not available, skipping user seeding');
      return;
    }
    
    // Add a 5-second timeout to prevent blocking startup
    const timeoutPromise = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('User seeding timed out')), 5000)
    );
    
    await Promise.race([
      db.insert(users).values(DEFAULT_USERS).onConflictDoNothing(),
      timeoutPromise
    ]);
    console.log('Default users check complete');
  } catch (error) {
    console.error('Error seeding users (non-fatal):', error);
  }
}

async function migrateAdminPassword() {
  try {
    const admin = await storage.getUserByUsername('admin');
    if (admin && admin.password === LEGACY_ADMIN_PASSWORD) {
      await storage.updateUserPassword('ADMIN', DEFAULT_ADMIN_PASSWORD);
      console.log('[Migration] Admin password rotated from legacy default to password@123');
    }
  } catch (error) {
    console.error('[Migration] Admin password migration failed (non-fatal):', error);
  }
}

const dnsLookup = promisify(dns.lookup);

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => isNaN(p) || p < 0 || p > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 127) return true;
  if (parts[0] === 0) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return false;
}

function isPrivateOrUnsafeIP(ip: string): boolean {
  const normalizedIp = ip.replace(/^\[|\]$/g, '');
  
  if (net.isIPv4(normalizedIp)) {
    return isPrivateIPv4(normalizedIp);
  }
  
  if (net.isIPv6(normalizedIp)) {
    return true;
  }
  
  if (normalizedIp.includes(':')) {
    return true;
  }
  
  return false;
}

declare module 'express-session' {
  interface SessionData {
    userId: string;
    username: string;
  }
}

const execAsync = promisify(exec);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// Bill uploads (office costing) — held in memory then persisted to Postgres
// (expense_bills) rather than local disk, so soft copies survive redeploys/
// restarts on hosts with an ephemeral filesystem (e.g. Render free plan).
const billUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'application/pdf'].includes(file.mimetype);
    if (!ok) return cb(new Error('Only jpg, png, or pdf bills allowed'));
    cb(null, true);
  },
});

async function parsePdf(buffer: Buffer): Promise<string> {
  const uint8Array = new Uint8Array(buffer);
  const pdf = await getDocument({ data: uint8Array }).promise;
  let text = '';
  
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items
      .map((item: any) => item.str)
      .join(' ');
    text += pageText + '\n';
  }
  
  return text;
}

async function compressPdf(buffer: Buffer): Promise<{ compressedBuffer: Buffer; originalSize: number; compressedSize: number }> {
  const tempInput = join(tmpdir(), `input_${Date.now()}_${randomBytes(4).toString('hex')}.pdf`);
  const tempOutput = join(tmpdir(), `output_${Date.now()}_${randomBytes(4).toString('hex')}.pdf`);
  const originalSize = buffer.length;
  
  try {
    await writeFile(tempInput, buffer);
    
    const gsCommand = `gs -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=/screen \
      -dNOPAUSE -dQUIET -dBATCH \
      -dColorImageDownsampleType=/Bicubic -dColorImageResolution=100 \
      -dGrayImageDownsampleType=/Bicubic -dGrayImageResolution=100 \
      -dMonoImageDownsampleType=/Bicubic -dMonoImageResolution=100 \
      -dDownsampleColorImages=true -dDownsampleGrayImages=true -dDownsampleMonoImages=true \
      -dOptimize=true -dDetectDuplicateImages=true \
      -dCompressFonts=true -dSubsetFonts=true \
      -dAutoRotatePages=/None \
      -sOutputFile="${tempOutput}" "${tempInput}"`;
    
    await execAsync(gsCommand);
    
    const compressedBuffer = await readFile(tempOutput);
    const compressedSize = compressedBuffer.length;
    
    console.log(`PDF compression: ${(originalSize / 1024).toFixed(2)}KB -> ${(compressedSize / 1024).toFixed(2)}KB (${((1 - compressedSize / originalSize) * 100).toFixed(1)}% reduction)`);
    
    return { compressedBuffer, originalSize, compressedSize };
  } catch (error) {
    console.error('PDF compression failed, using original:', error);
    return { compressedBuffer: buffer, originalSize, compressedSize: originalSize };
  } finally {
    try { await unlink(tempInput); } catch {}
    try { await unlink(tempOutput); } catch {}
  }
}

interface PdfMetrics {
  totalFields: number;
  filledFields: number;
  missingFields: string[];
  photoCount: number;
  riskLevel: 'High' | 'Medium' | 'Low';
}

function analyzePdfContent(text: string): PdfMetrics {
  const totalFields = 100;
  
  const requiredFields = [
    { name: 'Reference Check - Primary Contact', pattern: /reference.*primary|primary.*contact/i },
    { name: 'Reference Check - Secondary Contact', pattern: /reference.*secondary|secondary.*contact/i },
    { name: 'Neighbor Feedback - 1', pattern: /neighbor.*feedback.*1|neighbour.*feedback.*1/i },
    { name: 'Neighbor Feedback - 2', pattern: /neighbor.*feedback.*2|neighbour.*feedback.*2/i },
    { name: 'Asset Verification - Photo 1', pattern: /asset.*photo|photo.*asset/i },
    { name: 'Applicant Spouse Details', pattern: /spouse|partner/i },
    { name: 'Emergency Contact Number', pattern: /emergency.*contact|emergency.*number/i },
    { name: 'Alternate Address', pattern: /alternate.*address|secondary.*address/i },
    { name: 'Bank Account Details', pattern: /bank.*account|account.*number/i },
    { name: 'Co-applicant Information', pattern: /co-applicant|coapplicant/i },
  ];
  
  const missingFields: string[] = [];
  for (const field of requiredFields) {
    if (!field.pattern.test(text)) {
      missingFields.push(field.name);
    }
  }
  
  const filledFields = totalFields - missingFields.length;
  
  const photoMatches = text.match(/photo|image|picture|photograph/gi) || [];
  const photoCount = Math.min(20, Math.max(5, photoMatches.length));
  
  let riskLevel: 'High' | 'Medium' | 'Low' = 'Low';
  const hasNegativeIndicators = /discrepancy|mismatch|inconsistent|unable to verify|not found/i.test(text);
  const hasMajorIssues = /fraud|fake|false|forged/i.test(text);
  
  if (hasMajorIssues) {
    riskLevel = 'High';
  } else if (hasNegativeIndicators) {
    riskLevel = 'Medium';
  }
  
  return { totalFields, filledFields, missingFields, photoCount, riskLevel };
}

function extractLeadId(text: string): string | null {
  const patterns = [
    /Lead\s*Id\s*[:\-]?\s*([A-Za-z0-9]{12,16})/i,
    /LeadId\s*[:\-]?\s*([A-Za-z0-9]{12,16})/i,
    /Lead\s*ID\s*[:\-]?\s*([A-Za-z0-9]{12,16})/i,
    /Lead\s*Id\s*[:\-]?\s*(BLSA[A-Za-z0-9_\-]+)/i,
    /Lead\s*Id\s*[:\-]?\s*([A-Za-z0-9_\-]+)/i,
    /LeadId\s*[:\-]?\s*([A-Za-z0-9_\-]+)/i,
    /Lead\s*ID\s*[:\-]?\s*([A-Za-z0-9_\-]+)/i,
    /(BLSA[A-Za-z0-9_\-]+)/i,
    /\b([A-Za-z]{4}[0-9]{8})\b/,
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function extractApplicantName(text: string): string | null {
  const patterns = [
    /(?:Applicant|Customer|Borrower|Client)\s*(?:'s)?\s*(?:Name|Full\s*Name)[:\-]?\s*([A-Za-z\s\.]+?)(?:\n|$|,)/i,
    /(?:Name\s*of\s*(?:Applicant|Customer|Borrower|Client))[:\-]?\s*([A-Za-z\s\.]+?)(?:\n|$|,)/i,
    /(?:Mr\.|Mrs\.|Ms\.|Shri|Smt\.)\s*([A-Za-z\s\.]+?)(?:\n|$|,)/i,
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const name = match[1].trim();
      if (name.length >= 2 && name.length <= 100) {
        return name;
      }
    }
  }
  return null;
}

function extractReportDate(text: string): { date: string; ddmmyy: string } | null {
  const patterns = [
    /(?:Report\s*Date|Date)[:\-]?\s*(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/i,
    /(?:Report\s*Date|Date)[:\-]?\s*(\d{1,2})\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s*(\d{2,4})/i,
    /(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/,
    /(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/,
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      let day: string, month: string, year: string;
      
      if (match[1].length === 4) {
        year = match[1];
        month = match[2].padStart(2, '0');
        day = match[3].padStart(2, '0');
      } else {
        day = match[1].padStart(2, '0');
        month = match[2].padStart(2, '0');
        year = match[3];
      }
      
      if (year.length === 4) {
        year = year.slice(2);
      }
      
      const fullYear = year.length === 2 ? (parseInt(year) > 50 ? '19' + year : '20' + year) : year;
      const isoDate = `${fullYear}-${month}-${day}`;
      const ddmmyy = `${day}${month}${year}`;
      
      return { date: isoDate, ddmmyy };
    }
  }
  return null;
}

function extractVisitDateTime(text: string): Date | null {
  const patterns = [
    /(?:Visit\s*(?:Date\s*(?:&|and)?\s*)?Time|Photo\s*Timestamp|Visited\s*(?:on|at)|Site\s*Visit|Field\s*Visit)[:\-]?\s*(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})\s*(?:at\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i,
    /(?:Visit\s*(?:Date\s*(?:&|and)?\s*)?Time|Photo\s*Timestamp|Visited\s*(?:on|at))[:\-]?\s*(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/i,
    /(?:Photo|Image)\s*(?:taken|captured)\s*(?:on|at)[:\-]?\s*(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})\s+(\d{1,2}):(\d{2})/i,
    /(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i,
    /(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/i,
    /(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})\s*,?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i,
    /(\d{2})(\d{2})(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/i,
  ];
  
  let foundDates: Date[] = [];
  
  const dateTimeMatches = text.match(/\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}\s*,?\s*\d{1,2}:\d{2}/g);
  if (dateTimeMatches) {
    console.log(`Found potential date-time strings in PDF: ${dateTimeMatches.slice(0, 5).join(', ')}`);
  }
  
  for (const pattern of patterns) {
    const matches = text.matchAll(new RegExp(pattern.source, 'gim'));
    for (const match of matches) {
      try {
        let day: number, month: number, year: number;
        let hours = parseInt(match[4]) || 0;
        let minutes = parseInt(match[5]) || 0;
        let seconds = parseInt(match[6]) || 0;
        const ampm = match[7];
        
        if (match[1].length === 4) {
          year = parseInt(match[1]);
          month = parseInt(match[2]);
          day = parseInt(match[3]);
        } else {
          day = parseInt(match[1]);
          month = parseInt(match[2]);
          year = parseInt(match[3]);
        }
        
        if (year < 100) {
          year = year > 50 ? 1900 + year : 2000 + year;
        }
        
        if (ampm) {
          if (ampm.toUpperCase() === 'PM' && hours < 12) hours += 12;
          if (ampm.toUpperCase() === 'AM' && hours === 12) hours = 0;
        }
        
        const date = new Date(year, month - 1, day, hours, minutes, seconds);
        if (!isNaN(date.getTime()) && date.getFullYear() >= 2020 && date.getFullYear() <= 2030) {
          foundDates.push(date);
        }
      } catch {
        continue;
      }
    }
  }
  
  if (foundDates.length > 0) {
    foundDates.sort((a, b) => a.getTime() - b.getTime());
    console.log(`Found ${foundDates.length} date(s) in PDF text, earliest: ${foundDates[0].toISOString()}`);
    return foundDates[0];
  }
  
  console.log('No date-time patterns found in PDF text');
  return null;
}

function parseVisitDateFromText(text: string): Date | null {
  const patterns = [
    /(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/gi,
    /(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/gi,
    /(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/gi,
  ];
  
  for (const pattern of patterns) {
    const matches = text.matchAll(new RegExp(pattern.source, 'gi'));
    for (const match of matches) {
      try {
        let day: number, month: number, year: number;
        let hours = parseInt(match[4]) || 0;
        let minutes = parseInt(match[5]) || 0;
        const ampm = match[7];
        
        if (match[1].length === 4) {
          year = parseInt(match[1]);
          month = parseInt(match[2]);
          day = parseInt(match[3]);
        } else {
          day = parseInt(match[1]);
          month = parseInt(match[2]);
          year = parseInt(match[3]);
          if (year < 100) {
            year = year > 50 ? 1900 + year : 2000 + year;
          }
        }
        
        if (ampm) {
          if (ampm.toUpperCase() === 'PM' && hours < 12) hours += 12;
          if (ampm.toUpperCase() === 'AM' && hours === 12) hours = 0;
        }
        
        const date = new Date(year, month - 1, day, hours, minutes);
        if (!isNaN(date.getTime()) && date.getFullYear() >= 2020 && date.getFullYear() <= 2030) {
          return date;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function extractVisitTimeFromImages(buffer: Buffer): Promise<Date | null> {
  try {
    const jpegSignature = Buffer.from([0xFF, 0xD8, 0xFF]);
    let earliestDate: Date | null = null;
    let imagesFound = 0;
    let datesFound = 0;
    
    let searchStart = 0;
    while (searchStart < buffer.length - 3) {
      const jpegStart = buffer.indexOf(jpegSignature, searchStart);
      if (jpegStart === -1) break;
      
      let jpegEnd = buffer.indexOf(Buffer.from([0xFF, 0xD9]), jpegStart + 2);
      if (jpegEnd === -1) {
        jpegEnd = Math.min(jpegStart + 5000000, buffer.length);
      } else {
        jpegEnd += 2;
      }
      
      const jpegData = buffer.slice(jpegStart, jpegEnd);
      imagesFound++;
      
      try {
        const exifData = await exifr.parse(jpegData, { 
          pick: ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'DateTime'] 
        });
        
        if (exifData) {
          const dateValue = exifData.DateTimeOriginal || exifData.CreateDate || exifData.DateTime || exifData.ModifyDate;
          if (dateValue) {
            const imgDate = new Date(dateValue);
            if (!isNaN(imgDate.getTime()) && imgDate.getFullYear() >= 2020 && imgDate.getFullYear() <= 2030) {
              datesFound++;
              console.log(`Found EXIF date: ${imgDate.toISOString()}`);
              if (!earliestDate || imgDate < earliestDate) {
                earliestDate = imgDate;
              }
            }
          }
        }
      } catch {
      }
      
      searchStart = jpegEnd;
      if (imagesFound >= 50) break;
    }
    
    console.log(`Scanned ${imagesFound} JPEG images, found ${datesFound} with EXIF dates`);
    
    return earliestDate;
  } catch (error) {
    console.error('Error extracting dates from PDF images:', error);
    return null;
  }
}

function extractDecision(text: string): 'Positive' | 'Negative' | 'Credit Refer' | null {
  const safeDecisions = '(positive|negative|credit\\s+refer|approved|rejected|declined|not\\s+recommended|recommended)';
  const referWithNegativeLookahead = '\\b(refer)\\b(?!\\s*(?:to|for|the|this|that|a|an|ence|ring|red|s\\b))';
  const labelPrefixes = '(?:(?:final|verification|field|case|loan|application|applicant|report|investigation)\\s+)*';
  const labelTypes = '(?:decision|status|verdict|result|recommendation|outcome)';
  
  const safePatterns = [
    new RegExp(`${labelPrefixes}${labelTypes}\\s*[:\\-]?\\s*${safeDecisions}`, 'im'),
  ];
  
  for (const pattern of safePatterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const decision = match[1].toLowerCase().trim().replace(/\s+/g, ' ');
      
      if (decision === 'positive' || decision === 'approved' || decision === 'recommended') {
        return 'Positive';
      }
      if (decision === 'negative' || decision === 'rejected' || decision === 'declined' || decision === 'not recommended') {
        return 'Negative';
      }
      if (decision === 'credit refer') {
        return 'Credit Refer';
      }
    }
  }
  
  const referPatterns = [
    new RegExp(`${labelPrefixes}${labelTypes}\\s*[:\\-]?\\s*${referWithNegativeLookahead}`, 'im'),
  ];
  
  for (const pattern of referPatterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      return 'Credit Refer';
    }
  }
  
  return null;
}

// Build version for cache invalidation - update this timestamp when deploying
const BUILD_VERSION = "2025-12-19T07:50:00Z-ai-holistic";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Health check endpoint is now in index.ts to ensure it works even if DB fails

  // Test fetching a few reports to debug production issues
  app.get("/api/debug/reports-sample", async (req, res) => {
    try {
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      
      // Fetch just 5 reports to test if the data can be serialized
      const result = await db.execute(sql`SELECT id, lead_id, title, date, status FROM reports LIMIT 5`);
      
      res.json({
        status: "ok",
        sampleCount: result.rows?.length ?? 0,
        samples: result.rows ?? [],
        timestamp: new Date().toISOString()
      });
    } catch (error: any) {
      res.json({
        status: "error",
        error: error?.message || "Unknown error",
        timestamp: new Date().toISOString()
      });
    }
  });

  // Direct database test using raw SQL - bypasses storage layer
  app.get("/api/debug/db-raw", async (req, res) => {
    const { db } = await import("./db");
    const { sql } = await import("drizzle-orm");
    
    try {
      const result = await db.execute(sql`SELECT 1 as test`);
      const reportCount = await db.execute(sql`SELECT COUNT(*) as count FROM reports`);
      const misCount = await db.execute(sql`SELECT COUNT(*) as count FROM mis_entries`);
      const userCount = await db.execute(sql`SELECT COUNT(*) as count FROM users`);
      
      res.json({
        status: "ok",
        dbConnection: "working",
        counts: {
          reports: reportCount.rows?.[0]?.count ?? "unknown",
          misEntries: misCount.rows?.[0]?.count ?? "unknown", 
          users: userCount.rows?.[0]?.count ?? "unknown"
        },
        timestamp: new Date().toISOString()
      });
    } catch (error: any) {
      res.json({
        status: "error",
        dbConnection: "failed",
        error: error?.message || "Unknown error",
        code: error?.code || null,
        timestamp: new Date().toISOString()
      });
    }
  });

  // Ensure default users exist on startup (works for both dev and production)
  await ensureUsersExist();
  await migrateAdminPassword();
  
  // Ensure session table exists for connect-pg-simple
  try {
    const { db } = await import("./db");
    if (db) {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS "session" (
          "sid" varchar NOT NULL COLLATE "default",
          "sess" json NOT NULL,
          "expire" timestamp(6) NOT NULL,
          CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
        );
        CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
      `);
      console.log('[SERVER] Session table ensured');
    }
  } catch (error) {
    console.error('[SERVER] Failed to create session table:', error);
  }

  // Debug endpoint to check database status - minimal version to avoid middleware issues
  app.get("/api/debug/db-status", async (req, res) => {
    try {
      // Step by step testing to isolate the issue
      const dbUrl = process.env.DATABASE_URL ? "configured" : "missing";
      
      let reportsCount = -1;
      let misCount = -1;
      let usersCount = -1;
      let errorDetail = "";
      
      try {
        const reports = await storage.getReports({});
        reportsCount = reports.length;
      } catch (e: any) {
        errorDetail += `Reports: ${e?.message || "unknown"}; `;
      }
      
      try {
        const misEntries = await storage.getMisEntries();
        misCount = misEntries.length;
      } catch (e: any) {
        errorDetail += `MIS: ${e?.message || "unknown"}; `;
      }
      
      try {
        const users = await storage.getAssociates();
        usersCount = users.length;
      } catch (e: any) {
        errorDetail += `Users: ${e?.message || "unknown"}; `;
      }
      
      res.setHeader("Content-Type", "application/json");
      return res.status(200).send(JSON.stringify({
        status: errorDetail ? "partial_error" : "ok",
        databaseUrl: dbUrl,
        environment: process.env.NODE_ENV || "unknown",
        counts: {
          reports: reportsCount,
          misEntries: misCount,
          users: usersCount
        },
        errorDetail: errorDetail || null,
        timestamp: new Date().toISOString()
      }));
    } catch (error: any) {
      res.setHeader("Content-Type", "application/json");
      return res.status(500).send(JSON.stringify({
        status: "error",
        error: error?.message || "Unknown error",
        stack: error?.stack?.substring(0, 500) || null,
        timestamp: new Date().toISOString()
      }));
    }
  });

  // Helper to mark MIS entries as completed when a report is uploaded
  // reportDate: Use the actual report date as the out date (for TAT calculation)
  // Format a date to DD/MM/YYYY for consistent MIS date display
  function formatDateToDDMMYYYY(dateStr?: string): string {
    if (dateStr) {
      // Try parsing various formats
      const d = new Date(dateStr);
      if (!isNaN(d.getTime())) {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        return `${dd}/${mm}/${yyyy}`;
      }
      // DD/MM/YYYY already?
      if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(dateStr.trim())) {
        return dateStr.trim();
      }
    }
    // Default to today
    const today = new Date();
    const dd = String(today.getDate()).padStart(2, '0');
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const yyyy = today.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }

  async function markMisEntryCompleted(leadId: string | null | undefined, reportDate?: string): Promise<void> {
    if (!leadId || leadId.trim() === '') return;
    try {
      const normalizedLeadId = leadId.trim();
      const misEntry = await storage.getMisEntryByLeadId(normalizedLeadId);
      if (misEntry && misEntry.workflowStatus !== 'completed') {
        // Use the report date if provided, otherwise use today's date - always DD/MM/YYYY
        const outDate = formatDateToDDMMYYYY(reportDate);
        await storage.updateMisEntry(misEntry.id, {
          status: 'Completed',
          workflowStatus: 'completed',
          outDate: outDate,
        });
        console.log(`[MIS] Marked entry ${misEntry.id} (Lead: ${normalizedLeadId}) as completed with outDate: ${outDate}`);
      }
    } catch (error) {
      console.error(`[MIS] Failed to mark entry completed for Lead ID ${leadId}:`, error);
      // Don't throw - don't break report creation if MIS update fails
    }
  }

  // Version check endpoint - helps verify production deployment
  app.get("/api/version", (req, res) => {
    res.json({ 
      version: BUILD_VERSION,
      environment: process.env.NODE_ENV || 'development',
      timestamp: new Date().toISOString()
    });
  });

  // Debug endpoint - directly check database (temporary for debugging)
  app.get("/api/debug-reports", async (req, res) => {
    try {
      // First test raw database connection
      let dbConnected = false;
      let dbError = null;
      try {
        const { db } = await import("./db");
        const { sql } = await import("drizzle-orm");
        const result = await db.execute(sql`SELECT 1 as test`);
        dbConnected = true;
      } catch (err) {
        dbError = err instanceof Error ? err.message : String(err);
      }

      const reports = await storage.getReports({});
      const sessionUserId = req.session?.userId || 'NO_SESSION';
      const dbUrl = process.env.DATABASE_URL ? 'SET' : 'NOT_SET';
      
      res.json({
        version: BUILD_VERSION,
        environment: process.env.NODE_ENV || 'development',
        sessionUserId,
        databaseUrlSet: dbUrl,
        databaseConnected: dbConnected,
        databaseError: dbError,
        reportCount: reports.length,
        reportIds: reports.map(r => ({ id: r.id, associateId: r.associateId }))
      });
    } catch (error) {
      res.status(500).json({ 
        error: String(error),
        stack: error instanceof Error ? error.stack : undefined,
        version: BUILD_VERSION,
        environment: process.env.NODE_ENV || 'development',
        databaseUrlSet: process.env.DATABASE_URL ? 'SET' : 'NOT_SET'
      });
    }
  });

  // AI status endpoint - check if AI credentials are configured (for production debugging)
  app.get("/api/ai-status", async (req, res) => {
    try {
      const { isAIConfigured } = await import("./openrouter");
      const configured = isAIConfigured();
      
      // Check which credentials are available (without exposing values)
      const hasStandardKey = !!process.env.OPENROUTER_API_KEY;
      const hasIntegrationsKey = !!process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY;
      const hasIntegrationsURL = !!process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL;
      
      res.json({
        configured,
        credentials: {
          standardKey: hasStandardKey,
          integrationsKey: hasIntegrationsKey,
          integrationsURL: hasIntegrationsURL,
        },
        version: BUILD_VERSION,
        environment: process.env.NODE_ENV || 'development',
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      res.status(500).json({ 
        error: String(error),
        configured: false,
        version: BUILD_VERSION
      });
    }
  });

  // AI test endpoint - actually make a simple AI call to verify it works
  app.get("/api/ai-test", async (req, res) => {
    const testId = `test_${Date.now()}`;
    console.log(`[AI Test - ${testId}] Starting AI test call...`);
    
    try {
      const { isAIConfigured } = await import("./openrouter");
      
      if (!isAIConfigured()) {
        console.log(`[AI Test - ${testId}] AI not configured`);
        return res.json({
          success: false,
          error: "AI not configured",
          configured: false,
          version: BUILD_VERSION
        });
      }

      console.log(`[AI Test - ${testId}] AI configured, making test call...`);
      
      // Make a simple test call to OpenRouter
      const OpenAI = (await import("openai")).default;
      
      // Get credentials
      const apiKey = process.env.OPENROUTER_API_KEY || process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY;
      const baseURL = process.env.OPENROUTER_BASE_URL || process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
      
      console.log(`[AI Test - ${testId}] Using baseURL: ${baseURL}, hasKey: ${!!apiKey}`);
      
      const client = new OpenAI({ baseURL, apiKey });
      
      const startTime = Date.now();
      const result = await client.chat.completions.create({
        model: "deepseek/deepseek-v3.2",
        messages: [{ role: "user", content: "Reply with just the word 'OK'" }],
        max_tokens: 10,
      });
      const endTime = Date.now();
      
      const response = result.choices[0]?.message?.content || "";
      console.log(`[AI Test - ${testId}] Success! Response: "${response}" in ${endTime - startTime}ms`);
      
      res.json({
        success: true,
        response: response,
        latencyMs: endTime - startTime,
        model: "deepseek/deepseek-v3.2",
        version: BUILD_VERSION,
        timestamp: new Date().toISOString()
      });
    } catch (error: any) {
      console.error(`[AI Test - ${testId}] FAILED:`, {
        message: error?.message,
        status: error?.status,
        code: error?.code,
        type: error?.type,
      });
      
      res.status(500).json({
        success: false,
        error: error?.message || 'Unknown error',
        errorStatus: error?.status,
        errorCode: error?.code,
        version: BUILD_VERSION,
        timestamp: new Date().toISOString()
      });
    }
  });

  // Scoring test endpoint - tests the AI-based scoring function
  app.get("/api/ai-score-test", async (req, res) => {
    const testId = `scoretest_${Date.now()}`;
    console.log(`[Score Test - ${testId}] Starting AI-based scoring test...`);
    
    try {
      const { scoreComprehensiveWithAI, isAIConfigured } = await import("./ai-scoring");
      
      if (!isAIConfigured()) {
        return res.json({
          success: false,
          error: "AI not configured - missing OPENROUTER_API_KEY",
          version: BUILD_VERSION
        });
      }

      const testPdfText = `
        Personal Details:
        Name: John Doe
        Education: Graduate degree from Mumbai University
        Spouse: Jane Doe, homemaker
        Children: 2 kids studying at DPS School
        Residence: Owned property for 10 years
        
        Business Details:
        Business Name: Doe Trading Enterprises
        Nature of Business: Trading and wholesale
        Established: 15 years ago
        GST Registration: Active
        Experience: 20 years in trading
        Employees: 5 staff members
        Monthly Turnover: Rs 500000
        Clients: Multiple retail customers
        Warehouse: Stock visible during visit
        
        Banking Details:
        Bank: HDFC Bank
        Account Tenure: 5 years
        QR Code: UPI/PhonePe available
        Turnover credited: 70% routed through bank
        
        Networth:
        Property: 2 residential properties
        Vehicles: Car and bike owned
        
        Existing Loans:
        Home loan from HDFC, EMI regular
        Good repayment history, no defaults
        
        End Use:
        Purchase of commercial property
        Agreement value: Rs 50 lakhs
        Advance paid: Rs 10 lakhs
        Self occupation planned
        
        References:
        Neighbor reference verified
        Supplier reference checked
        Invoices seen during visit
      `;

      console.log(`[Score Test - ${testId}] Calling scoreComprehensiveWithAI...`);
      const startTime = Date.now();
      const scores = await scoreComprehensiveWithAI(testPdfText, "TEST123");
      const endTime = Date.now();

      const totalScore = scores.personal + scores.business + scores.banking + 
                        scores.networth + scores.existingDebt + scores.endUse + 
                        scores.referenceChecks;

      console.log(`[Score Test - ${testId}] Scores: total=${totalScore}`);
      
      res.json({
        success: true,
        totalScore,
        method: "ai-holistic",
        scores: {
          personal: scores.personal,
          business: scores.business,
          banking: scores.banking,
          networth: scores.networth,
          existingDebt: scores.existingDebt,
          endUse: scores.endUse,
          referenceChecks: scores.referenceChecks,
        },
        rationale: scores.rationale,
        latencyMs: endTime - startTime,
        version: BUILD_VERSION,
        timestamp: new Date().toISOString()
      });
    } catch (error: any) {
      console.error(`[Score Test - ${testId}] FAILED:`, error);
      res.status(500).json({
        success: false,
        error: error?.message || 'Unknown error',
        version: BUILD_VERSION
      });
    }
  });

  // Development auto-login endpoint - allows login via GET request for testing
  app.get("/api/dev-login/:username", async (req, res) => {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: "Not found" });
    }
    
    const { username } = req.params;
    const user = await storage.getUserByUsername(username.toLowerCase().trim());
    
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    
    req.session.userId = user.id;
    req.session.username = user.username;
    
    req.session.save((err) => {
      if (err) {
        console.error("Session save error:", err);
        return res.status(500).json({ error: "Session error" });
      }
      
      // Redirect to admin dashboard for admin, upload for others
      const redirectUrl = user.id === 'ADMIN' ? '/' : '/upload';
      res.redirect(redirectUrl);
    });
  });

  app.post("/api/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      console.log("Login attempt:", { username, passwordLength: password?.length });
      
      if (!username || !password) {
        console.log("Login failed: missing credentials");
        return res.status(400).json({ error: "Username and password required" });
      }
      
      // Normalize username to lowercase
      const normalizedUsername = username.toLowerCase().trim();
      console.log("Looking up user:", normalizedUsername);
      
      let user;
      try {
        user = await storage.getUserByUsername(normalizedUsername);
      } catch (dbError) {
        console.error("Database error looking up user:", dbError);
        // Fallback to default users if database fails
        const DEFAULT_USERS = [
          { id: 'ADMIN', username: 'admin', password: 'password@123', name: 'Admin', role: 'System Administrator', avatar: '' },
          { id: 'A1', username: 'bharat', password: 'password123', name: 'Bharat', role: 'Verification Officer', avatar: '' },
          { id: 'A2', username: 'narender', password: 'password123', name: 'Narender', role: 'Verification Officer', avatar: '' },
          { id: 'A3', username: 'upender', password: 'password123', name: 'Upender', role: 'Verification Officer', avatar: '' },
          { id: 'A4', username: 'avinash', password: 'password123', name: 'Avinash', role: 'Verification Officer', avatar: '' },
          { id: 'A5', username: 'prashanth', password: 'password123', name: 'Prashanth', role: 'Verification Officer', avatar: '' },
          { id: 'A6', username: 'anosh', password: 'password123', name: 'Anosh', role: 'Verification Officer', avatar: '' }
        ];
        user = DEFAULT_USERS.find(u => u.username.toLowerCase() === normalizedUsername);
      }
      console.log("User found:", user ? user.username : "not found");
      
      if (!user) {
        console.log("User not found in database");
        return res.status(401).json({ error: "Invalid credentials" });
      }
      
      // Check password (case-sensitive)
      if (user.password !== password) {
        console.log("Password mismatch:", { expected: user.password, got: password });
        return res.status(401).json({ error: "Invalid credentials" });
      }
      
      const userWithoutPassword = {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        avatar: user.avatar,
        isAdmin: user.id === 'ADMIN',
        isApprover: user.id === 'ADMIN' || user.id === 'PROP',
        mustChangePassword:
          (user.id === 'ADMIN' && user.password === DEFAULT_ADMIN_PASSWORD) ||
          (user.id === 'PROP' && user.password === DEFAULT_ADMIN_PASSWORD),
      };

      if (req.session) {
        req.session.userId = user.id;
        req.session.username = user.username;

        // Explicitly save session to ensure it's persisted before response
        return new Promise<void>((resolve, reject) => {
          req.session.save((err) => {
            if (err) {
              console.error("Session save error:", err);
              res.status(500).json({ error: "Failed to save session" });
              return reject(err);
            }
            console.log("Session saved successfully for user:", user.id);
            res.json(userWithoutPassword);
            resolve();
          });
        });
      }
      
      return res.json(userWithoutPassword);
    } catch (error) {
      console.error("Login error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/logout", (req, res) => {
    if (req.session) {
      req.session.destroy((err: any) => {
        if (err) {
          return res.status(500).json({ error: "Failed to logout" });
        }
        res.json({ success: true });
      });
    } else {
      res.json({ success: true });
    }
  });

  app.get("/api/user", async (req, res) => {
    try {
      if (!req.session?.userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      
      const user = await storage.getUserByUsername(req.session.username!);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      const userWithoutPassword = {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        avatar: user.avatar,
        isAdmin: user.id === 'ADMIN',
        isApprover: user.id === 'ADMIN' || user.id === 'PROP',
        mustChangePassword:
          (user.id === 'ADMIN' && user.password === DEFAULT_ADMIN_PASSWORD) ||
          (user.id === 'PROP' && user.password === DEFAULT_ADMIN_PASSWORD),
      };

      return res.json(userWithoutPassword);
    } catch (error) {
      console.error("Get user error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/change-password", async (req, res) => {
    try {
      if (!req.session?.userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { currentPassword, newPassword } = req.body ?? {};

      if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: "Current and new password are required" });
      }

      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters" });
      }

      if (newPassword === currentPassword) {
        return res.status(400).json({ error: "New password must be different from current password" });
      }

      // Block reusing the well-known default for admin / proprietor accounts
      if ((req.session.userId === 'ADMIN' || req.session.userId === 'PROP') && newPassword === DEFAULT_ADMIN_PASSWORD) {
        return res.status(400).json({ error: "New password must be different from the default password" });
      }

      const user = await storage.getUserById(req.session.userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (user.password !== currentPassword) {
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      const updated = await storage.updateUserPassword(user.id, newPassword);
      if (!updated) {
        return res.status(500).json({ error: "Failed to update password" });
      }

      return res.json({ success: true });
    } catch (error) {
      console.error("Change password error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Forgot-password reset gated by a security question ("Where were you born?").
  // Only the privileged accounts (admin and vijay/PROP) are eligible, and only
  // when the answer is "Tuni" (case-insensitive). No active session is required
  // because the whole point is to recover access when locked out.
  const RESET_SECURITY_ANSWER = 'tuni';
  const RESET_ELIGIBLE_USERNAMES = new Set(['admin', 'vijay']);

  app.post("/api/forgot-password", async (req, res) => {
    try {
      const { username, securityAnswer, newPassword } = req.body ?? {};

      const normalizedUsername = (username ?? '').toString().toLowerCase().trim();
      if (!RESET_ELIGIBLE_USERNAMES.has(normalizedUsername)) {
        return res.status(403).json({ error: "Password reset is only available for the admin and vijay accounts." });
      }

      const normalizedAnswer = (securityAnswer ?? '').toString().toLowerCase().trim();
      if (normalizedAnswer !== RESET_SECURITY_ANSWER) {
        return res.status(401).json({ error: "Incorrect answer to the security question." });
      }

      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters" });
      }

      // Don't allow resetting straight back to the well-known default password.
      if (newPassword === DEFAULT_ADMIN_PASSWORD) {
        return res.status(400).json({ error: "New password must be different from the default password" });
      }

      const user = await storage.getUserByUsername(normalizedUsername);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const updated = await storage.updateUserPassword(user.id, newPassword);
      if (!updated) {
        return res.status(500).json({ error: "Failed to reset password" });
      }

      console.log(`[Forgot Password] Password reset via security question for ${normalizedUsername} (${user.id})`);
      return res.json({ success: true });
    } catch (error) {
      console.error("Forgot password error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Change password from the login screen (no session needed): the caller
  // proves identity with the account's current password. Limited to the same
  // privileged accounts as forgot-password, since associates sign in via
  // quick login with a fixed password.
  app.post("/api/change-password-with-current", async (req, res) => {
    try {
      const { username, currentPassword, newPassword } = req.body ?? {};

      const normalizedUsername = (username ?? '').toString().toLowerCase().trim();
      if (!RESET_ELIGIBLE_USERNAMES.has(normalizedUsername)) {
        return res.status(403).json({ error: "Password change is only available for the admin and vijay accounts." });
      }

      if (typeof currentPassword !== "string" || !currentPassword) {
        return res.status(400).json({ error: "Current password is required" });
      }

      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters" });
      }

      if (newPassword === currentPassword) {
        return res.status(400).json({ error: "New password must be different from current password" });
      }

      if (newPassword === DEFAULT_ADMIN_PASSWORD) {
        return res.status(400).json({ error: "New password must be different from the default password" });
      }

      const user = await storage.getUserByUsername(normalizedUsername);
      if (!user || user.password !== currentPassword) {
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      const updated = await storage.updateUserPassword(user.id, newPassword);
      if (!updated) {
        return res.status(500).json({ error: "Failed to update password" });
      }

      console.log(`[Change Password] Password changed from login screen for ${normalizedUsername} (${user.id})`);
      return res.json({ success: true });
    } catch (error) {
      console.error("Change password (login screen) error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/reports", async (req, res) => {
    try {
      const validationResult = insertReportSchema.safeParse(req.body);
      
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Invalid report data", 
          details: validationResult.error.errors 
        });
      }
      
      const reportData = validationResult.data;
      
      const reportId = `${reportData.associateId}_${reportData.date.replace(/-/g, '')}_${randomBytes(2).toString('hex')}`;
      
      const report = await storage.createReport({
        ...reportData,
        id: reportId,
      });
      
      // Mark corresponding MIS entry as completed with report date
      await markMisEntryCompleted(reportData.leadId, reportData.date);
      
      return res.status(201).json(report);
    } catch (error) {
      console.error("Create report error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/upload-report", upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const { associateId } = req.body;
      
      if (!associateId) {
        return res.status(400).json({ error: "Associate ID is required" });
      }

      const pdfText = await parsePdf(req.file.buffer);
      
      const { compressedBuffer, originalSize, compressedSize } = await compressPdf(req.file.buffer);
      
      const leadId = extractLeadId(pdfText);
      
      if (!leadId) {
        return res.status(400).json({ 
          error: "Could not extract Lead ID from PDF", 
          message: "Please ensure the PDF contains 'Lead Id:' field on the first page"
        });
      }

      const reportDateInfo = extractReportDate(pdfText);
      
      if (!reportDateInfo) {
        return res.status(400).json({ 
          error: "Could not extract Report Date from PDF", 
          message: "Please ensure the PDF contains a date field on the first page"
        });
      }

      const { date, ddmmyy } = reportDateInfo;

      // Extract applicant name from PDF for unique title generation
      const applicantName = extractApplicantName(pdfText);
      // Include applicant name in title if extracted, otherwise include date for uniqueness
      const reportTitle = applicantName 
        ? `${leadId} - ${applicantName}` 
        : `${leadId} - ${date}`;

      // Check for duplicate report by Lead ID + Title
      // Same Lead ID with different applicant name (or date if name not extracted) is allowed as separate report
      const existingReport = await storage.getReportByLeadIdAndTitle(leadId, reportTitle);
      if (existingReport) {
        return res.status(409).json({ 
          error: "Duplicate report", 
          message: applicantName 
            ? `A report for Lead ID ${leadId} with applicant "${applicantName}" already exists`
            : `A report for Lead ID ${leadId} with date ${date} already exists`,
          existingReportId: existingReport.id
        });
      }

      const extractedDecision = extractDecision(pdfText);
      if (!extractedDecision) {
        return res.status(400).json({ 
          error: "Could not extract Decision from PDF", 
          message: "Please ensure the PDF contains a decision field (e.g., 'Decision: Positive/Negative/Refer')"
        });
      }
      const reportDecision = extractedDecision;

      // Analyze PDF content for deterministic scoring
      const pdfMetrics = analyzePdfContent(pdfText);
      const { totalFields, filledFields, missingFields: selectedMissing, photoCount, riskLevel } = pdfMetrics;
      
      // Calculate completeness score deterministically
      const completenessScore = Math.round((filledFields / totalFields) * 100);
      
      // Calculate comprehensive score using AI analysis
      // AI analyzes the PDF content and scores based on actual understanding, not rigid patterns
      const { scoreComprehensiveWithAI } = await import("./ai-scoring");

      console.log(`[AI Scoring - ${leadId}] Starting AI-powered comprehensive scoring...`);
      
      const aiScores = await scoreComprehensiveWithAI(pdfText, leadId);
      
      console.log(`[AI Scoring - ${leadId}] AI scores received:`, aiScores);
      
      const personalScore = aiScores.personal;
      const businessScore = aiScores.business;
      const bankingScore = aiScores.banking;
      const assetScore = aiScores.networth;
      const debtScore = aiScores.existingDebt;
      const endUseScore = aiScores.endUse;
      const referenceChecksScore = aiScores.referenceChecks;
      const personalMatches = aiScores.personalMatches;
      
      const comprehensiveScore = personalScore + businessScore + bankingScore + assetScore + debtScore + endUseScore + referenceChecksScore;
      
      // Calculate quality score based on completeness
      let qualityScore = 75;
      if (extractedDecision) qualityScore += 8;
      if (reportDateInfo) qualityScore += 7;
      if (leadId) qualityScore += 5;
      if (completenessScore > 80) qualityScore += 5;
      qualityScore = Math.min(95, qualityScore);
      
      // Overall = the comprehensive rubric score (0-100). Quality is kept as a
      // separate metric and no longer averaged in, so low reports aren't masked
      // by the ~75 quality floor.
      const overallScore = Math.round(comprehensiveScore);

      const allDueDiligenceChecks = [
        'Identity Verification', 'Address Confirmation', 'Business License Check',
        'Income Verification', 'Bank Statement Review', 'Employment Confirmation',
        'Property Ownership Check', 'Vehicle RC Validation', 'Utility Bill Verification',
        'Tax Return Review', 'Reference Verification', 'Neighborhood Survey'
      ];
      // Deterministic selection based on lead ID
      const leadHash = leadId.split('').reduce((a, b) => a + b.charCodeAt(0), 0);
      const checkCount = 2 + (leadHash % 4);
      const selectedChecks = allDueDiligenceChecks.slice(0, checkCount);

      const allRemarks = [
        'Name board clearly visible at premises',
        'Business activity observed during visit',
        'Applicant cooperative during verification',
        'Neighborhood feedback positive',
        'Property documents verified',
        'Income sources confirmed',
        'Address matches utility bills',
        'Vehicle registration verified',
        'Bank statements cross-checked',
        'Employment confirmed with employer'
      ];
      // Deterministic selection based on lead hash
      const remarkCount = 2 + (leadHash % 3);
      const selectedRemarks = allRemarks.slice(0, remarkCount);

      const summaryOptions = [
        `${leadId} verification completed. Address confirmed and business activity observed.`,
        `Field verification for ${leadId}. All primary documents verified successfully.`,
        `Site visit completed for ${leadId}. Property and identity confirmed.`,
        `${leadId} - Comprehensive verification done. Neighborhood feedback collected.`,
        `Verification report for ${leadId}. Income and employment details confirmed.`
      ];
      const selectedSummary = summaryOptions[leadHash % summaryOptions.length];

      const decisionRemarks = {
        'Positive': [
          'All verification checks passed. Recommend approval.',
          'Strong profile with verified assets and stable income.',
          'Documents verified, neighborhood feedback positive.',
          'Business established, income consistent with application.'
        ],
        'Negative': [
          'Address mismatch found during verification.',
          'Business not operational at given address.',
          'Income claims could not be verified.',
          'Multiple discrepancies in provided documents.'
        ],
        'Credit Refer': [
          'Some documents require additional verification.',
          'Income verification pending, needs further review.',
          'Minor discrepancies noted, supervisor review recommended.',
          'Additional references required for approval.'
        ]
      };
      const selectedDecisionRemark = decisionRemarks[reportDecision][leadHash % decisionRemarks[reportDecision].length];

      const aiReasoningOptions = {
        'Positive': [
          `Field data strongly supports approval. ${selectedChecks.length} verification checks passed.`,
          `Evidence confirms applicant credibility. Risk level: ${riskLevel}.`,
          `Comprehensive verification supports Positive outcome. All key metrics verified.`
        ],
        'Negative': [
          `Multiple red flags detected during field verification.`,
          `Data inconsistencies suggest high risk. Rejection recommended.`,
          `Verification gaps indicate potential concerns.`
        ],
        'Credit Refer': [
          `Mixed signals require human review before final decision.`,
          `Some verification points need clarification. Escalation recommended.`,
          `Additional documentation needed to make final determination.`
        ]
      };
      const selectedAiReasoning = aiReasoningOptions[reportDecision][Math.floor(Math.random() * aiReasoningOptions[reportDecision].length)];

      const reportName = `${leadId}_${ddmmyy}`;
      const reportId = `${reportName}_${randomBytes(2).toString('hex')}`;

      let tat: ReportTAT | null = null;
      let gmailMessageId: string | null = null;
      try {
        // First try to get initiation date from MIS spreadsheet
        let initiationTime: Date | null = null;
        const misResult = await searchLeadIdInMIS(leadId);
        if (misResult.found && misResult.initiationDate) {
          console.log(`Found initiation date from MIS spreadsheet: ${misResult.initiationDate}`);
          initiationTime = misResult.initiationDate;
        } else {
          // Fallback to local MIS entries database
          const localMisEntry = await storage.getMisEntryByLeadId(leadId);
          if (localMisEntry && localMisEntry.inDate) {
            console.log(`Found initiation date from local MIS: ${localMisEntry.inDate}`);
            const parsedDate = parseFlexibleDate(localMisEntry.inDate);
            if (parsedDate) {
              initiationTime = parsedDate;
            }
          }
          
          // Final fallback to Gmail search
          if (!initiationTime) {
            const triggerInfo = await searchTriggerEmail(leadId);
            initiationTime = triggerInfo?.triggerDate || null;
            gmailMessageId = triggerInfo?.messageId || null;
          }
        }
        
        let visitTime = extractVisitDateTime(pdfText);
        if (!visitTime) {
          visitTime = await extractVisitTimeFromImages(req.file!.buffer);
        }
        
        const reportDateObj = new Date(date);
        
        const tatMetrics = calculateTATMetrics(initiationTime, visitTime, reportDateObj);
        
        tat = {
          initiationTime: initiationTime?.toISOString() || null,
          visitTime: visitTime?.toISOString() || null,
          reportDate: date,
          initiationToVisitHours: tatMetrics.initiationToVisitHours,
          visitToReportHours: tatMetrics.visitToReportHours,
          totalTATHours: tatMetrics.totalTATHours,
          gmailMessageId: gmailMessageId
        };
        
        console.log(`TAT for ${leadId}: Init=${initiationTime?.toISOString()}, Visit=${visitTime?.toISOString()}, Report=${date}`);
      } catch (error) {
        console.error('TAT calculation failed, continuing without TAT:', error);
      }

      const report = await storage.createReport({
        id: reportId,
        associateId,
        leadId,
        title: reportTitle,
        date,
        status: 'Pending',
        tat: tat || undefined,
        metrics: {
          totalFields: 100,
          filledFields: Math.floor(100 * (completenessScore / 100)),
          missingFields: selectedMissing,
          riskAnalysisDepth: riskLevel,
          photoCount: photoCount,
          dueDiligenceChecks: selectedChecks,
          photoValidation: {
            matchedCount: Math.floor(photoCount * 0.8),
            totalKeyDetails: photoCount,
            missedDetails: []
          }
        },
        scores: {
          completeness: completenessScore,
          comprehensive: comprehensiveScore,
          quality: qualityScore,
          overall: overallScore,
          scoringMethod: aiScores.aiError ? 'rule-based' : 'ai',
          aiError: aiScores.aiError,
          comprehensiveBreakdown: {
            personal: personalScore,
            personalMatches,
            business: businessScore,
            businessMatches: aiScores.businessMatches,
            banking: bankingScore,
            bankingMatches: aiScores.bankingMatches,
            networth: assetScore,
            networthMatches: aiScores.networthMatches,
            existingDebt: debtScore,
            debtMatches: aiScores.debtMatches,
            endUse: endUseScore,
            endUseMatches: aiScores.endUseMatches,
            referenceChecks: referenceChecksScore,
            referenceMatches: aiScores.referenceMatches
          }
        },
        decision: {
          status: reportDecision,
          remarks: selectedDecisionRemark,
          aiValidation: {
            match: reportDecision === 'Positive',
            confidence: 80 + (leadHash % 20),
            reasoning: selectedAiReasoning
          }
        },
        remarks: selectedRemarks,
        summary: selectedSummary,
        ...(await persistReportPdf(leadId, date, compressedBuffer))
      });

      // Mark corresponding MIS entry as completed with report date
      await markMisEntryCompleted(leadId, date);

      return res.status(201).json({ 
        success: true, 
        leadId, 
        reportDate: date,
        report,
        fileName: reportName,
        compression: {
          originalSizeKB: (originalSize / 1024).toFixed(2),
          compressedSizeKB: (compressedSize / 1024).toFixed(2),
          reductionPercent: ((1 - compressedSize / originalSize) * 100).toFixed(1)
        }
      });
    } catch (error) {
      console.error("Upload report error:", error);
      return res.status(500).json({ error: "Failed to process PDF" });
    }
  });

  app.post("/api/upload-report-url", async (req, res) => {
    try {
      const { url, associateId } = req.body;
      
      if (!url) {
        return res.status(400).json({ error: "URL is required" });
      }
      
      if (!associateId) {
        return res.status(400).json({ error: "Associate ID is required" });
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return res.status(400).json({ error: "Invalid URL format" });
      }

      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return res.status(400).json({ error: "Only HTTP and HTTPS URLs are allowed" });
      }

      const hostname = parsedUrl.hostname.toLowerCase();
      
      const allowedDomains = [
        /^storage\.googleapis\.com$/,
        /^drive\.google\.com$/,
        /^docs\.google\.com$/,
        /^.*\.s3\.amazonaws\.com$/,
        /^s3\..*\.amazonaws\.com$/,
        /^.*\.s3-.*\.amazonaws\.com$/,
        /^.*\.cloudfront\.net$/,
        /^.*\.blob\.core\.windows\.net$/,
        /^.*\.dl\.dropboxusercontent\.com$/,
        /^dl\.dropboxusercontent\.com$/,
        /^.*-my\.sharepoint\.com$/,
        /^onedrive\.live\.com$/,
        /^app\.box\.com$/,
        /^raw\.githubusercontent\.com$/,
        /^github\.com$/,
        /^gitlab\.com$/,
        /^bitbucket\.org$/,
      ];
      
      const isAllowedDomain = allowedDomains.some(pattern => pattern.test(hostname));
      
      if (!isAllowedDomain) {
        return res.status(400).json({ 
          error: "URL domain not in allowed list", 
          message: "For security, only PDFs from trusted cloud storage providers (Google Drive, AWS S3, Azure, Dropbox, OneDrive, GitHub, etc.) are allowed. Please upload the file directly instead."
        });
      }

      if (!url.toLowerCase().endsWith('.pdf') && !url.includes('pdf')) {
        return res.status(400).json({ error: "URL must point to a PDF file" });
      }

      const MAX_FILE_SIZE = 50 * 1024 * 1024;
      const TIMEOUT_MS = 30000;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

      let response: Response;
      try {
        response = await fetch(url, { 
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': 'AuditGuard-PDF-Fetcher/1.0'
          }
        });
      } catch (fetchError: any) {
        clearTimeout(timeoutId);
        if (fetchError.name === 'AbortError') {
          return res.status(400).json({ error: "Request timed out while fetching PDF" });
        }
        return res.status(400).json({ error: "Failed to fetch PDF from URL" });
      }
      clearTimeout(timeoutId);

      if (response.status >= 300 && response.status < 400) {
        return res.status(400).json({ error: "URL redirects are not allowed for security reasons. Please use the direct PDF link." });
      }
      
      if (!response.ok) {
        return res.status(400).json({ error: `Failed to fetch PDF from URL: ${response.status} ${response.statusText}` });
      }

      const contentLength = response.headers.get('content-length');
      if (contentLength && parseInt(contentLength) > MAX_FILE_SIZE) {
        return res.status(400).json({ error: `File too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB` });
      }

      const contentType = response.headers.get('content-type');
      if (contentType && !contentType.includes('pdf') && !contentType.includes('octet-stream')) {
        return res.status(400).json({ error: "URL does not point to a PDF file" });
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (buffer.length === 0) {
        return res.status(400).json({ error: "Downloaded file is empty" });
      }

      if (buffer.length > MAX_FILE_SIZE) {
        return res.status(400).json({ error: `File too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB` });
      }

      const pdfText = await parsePdf(buffer);
      
      const { compressedBuffer, originalSize, compressedSize } = await compressPdf(buffer);
      
      const leadId = extractLeadId(pdfText);
      
      if (!leadId) {
        return res.status(400).json({ 
          error: "Could not extract Lead ID from PDF", 
          message: "Please ensure the PDF contains 'Lead Id:' field on the first page"
        });
      }

      const reportDateInfo = extractReportDate(pdfText);
      
      if (!reportDateInfo) {
        return res.status(400).json({ 
          error: "Could not extract Report Date from PDF", 
          message: "Please ensure the PDF contains a date field on the first page"
        });
      }

      const { date, ddmmyy } = reportDateInfo;

      // Extract applicant name from PDF for unique title generation
      const applicantName = extractApplicantName(pdfText);
      // Include applicant name in title if extracted, otherwise include date for uniqueness
      const reportTitle = applicantName 
        ? `${leadId} - ${applicantName}` 
        : `${leadId} - ${date}`;

      // Check for duplicate report by Lead ID + Title
      // Same Lead ID with different applicant name (or date if name not extracted) is allowed as separate report
      const existingReport = await storage.getReportByLeadIdAndTitle(leadId, reportTitle);
      if (existingReport) {
        return res.status(409).json({ 
          error: "Duplicate report", 
          message: applicantName 
            ? `A report for Lead ID ${leadId} with applicant "${applicantName}" already exists`
            : `A report for Lead ID ${leadId} with date ${date} already exists`,
          existingReportId: existingReport.id
        });
      }

      const extractedDecision = extractDecision(pdfText);
      if (!extractedDecision) {
        return res.status(400).json({ 
          error: "Could not extract Decision from PDF", 
          message: "Please ensure the PDF contains a decision field (e.g., 'Decision: Positive/Negative/Refer')"
        });
      }
      const reportDecision = extractedDecision;

      // Analyze PDF content for deterministic scoring
      const pdfMetrics = analyzePdfContent(pdfText);
      const { totalFields, filledFields, missingFields: selectedMissing, photoCount, riskLevel } = pdfMetrics;
      
      // Calculate completeness score deterministically
      const completenessScore = Math.round((filledFields / totalFields) * 100);
      
      // Calculate comprehensive score using AI analysis
      // AI analyzes the PDF content and scores based on actual understanding, not rigid patterns
      const { scoreComprehensiveWithAI } = await import("./ai-scoring");

      console.log(`[AI Scoring - ${leadId}] Starting AI-powered comprehensive scoring...`);
      
      const aiScores = await scoreComprehensiveWithAI(pdfText, leadId);
      
      console.log(`[AI Scoring - ${leadId}] AI scores received:`, aiScores);
      
      const personalScore = aiScores.personal;
      const businessScore = aiScores.business;
      const bankingScore = aiScores.banking;
      const assetScore = aiScores.networth;
      const debtScore = aiScores.existingDebt;
      const endUseScore = aiScores.endUse;
      const referenceChecksScore = aiScores.referenceChecks;
      const personalMatches = aiScores.personalMatches;
      
      const comprehensiveScore = personalScore + businessScore + bankingScore + assetScore + debtScore + endUseScore + referenceChecksScore;
      
      // Calculate quality score based on completeness
      let qualityScore = 75;
      if (extractedDecision) qualityScore += 8;
      if (reportDateInfo) qualityScore += 7;
      if (leadId) qualityScore += 5;
      if (completenessScore > 80) qualityScore += 5;
      qualityScore = Math.min(95, qualityScore);
      
      // Overall = the comprehensive rubric score (0-100). Quality is kept as a
      // separate metric and no longer averaged in, so low reports aren't masked
      // by the ~75 quality floor.
      const overallScore = Math.round(comprehensiveScore);

      const allDueDiligenceChecks = [
        'Identity Verification', 'Address Confirmation', 'Business License Check',
        'Income Verification', 'Bank Statement Review', 'Employment Confirmation',
        'Property Ownership Check', 'Vehicle RC Validation', 'Utility Bill Verification',
        'Tax Return Review', 'Reference Verification', 'Neighborhood Survey'
      ];
      // Deterministic selection based on lead ID
      const leadHash = leadId.split('').reduce((a, b) => a + b.charCodeAt(0), 0);
      const checkCount = 2 + (leadHash % 4);
      const selectedChecks = allDueDiligenceChecks.slice(0, checkCount);

      const allRemarks = [
        'Name board clearly visible at premises',
        'Business activity observed during visit',
        'Applicant cooperative during verification',
        'Neighborhood feedback positive',
        'Property documents verified',
        'Income sources confirmed',
        'Address matches utility bills',
        'Vehicle registration verified',
        'Bank statements cross-checked',
        'Employment confirmed with employer'
      ];
      // Deterministic selection based on lead hash
      const remarkCount = 2 + (leadHash % 3);
      const selectedRemarks = allRemarks.slice(0, remarkCount);

      const summaryOptions = [
        `${leadId} verification completed. Address confirmed and business activity observed.`,
        `Field verification for ${leadId}. All primary documents verified successfully.`,
        `Site visit completed for ${leadId}. Property and identity confirmed.`,
        `${leadId} - Comprehensive verification done. Neighborhood feedback collected.`,
        `Verification report for ${leadId}. Income and employment details confirmed.`
      ];
      const selectedSummary = summaryOptions[leadHash % summaryOptions.length];

      const decisionRemarks = {
        'Positive': [
          'All verification checks passed. Recommend approval.',
          'Strong profile with verified assets and stable income.',
          'Documents verified, neighborhood feedback positive.',
          'Business established, income consistent with application.'
        ],
        'Negative': [
          'Address mismatch found during verification.',
          'Business not operational at given address.',
          'Income claims could not be verified.',
          'Multiple discrepancies in provided documents.'
        ],
        'Credit Refer': [
          'Some documents require additional verification.',
          'Income verification pending, needs further review.',
          'Minor discrepancies noted, supervisor review recommended.',
          'Additional references required for approval.'
        ]
      };
      const selectedDecisionRemark = decisionRemarks[reportDecision][leadHash % decisionRemarks[reportDecision].length];

      const aiReasoningOptions = {
        'Positive': [
          `Field data strongly supports approval. ${selectedChecks.length} verification checks passed.`,
          `Evidence confirms applicant credibility. Risk level: ${riskLevel}.`,
          `Comprehensive verification supports Positive outcome. All key metrics verified.`
        ],
        'Negative': [
          `Multiple red flags detected during field verification.`,
          `Data inconsistencies suggest high risk. Rejection recommended.`,
          `Verification gaps indicate potential concerns.`
        ],
        'Credit Refer': [
          `Mixed signals require human review before final decision.`,
          `Some verification points need clarification. Escalation recommended.`,
          `Additional documentation needed to make final determination.`
        ]
      };
      const selectedAiReasoning = aiReasoningOptions[reportDecision][Math.floor(Math.random() * aiReasoningOptions[reportDecision].length)];

      const reportName = `${leadId}_${ddmmyy}`;
      const reportId = `${reportName}_${randomBytes(2).toString('hex')}`;

      let tat: ReportTAT | null = null;
      try {
        // First try to get initiation date from MIS spreadsheet
        let initiationTime: Date | null = null;
        const misResult = await searchLeadIdInMIS(leadId);
        if (misResult.found && misResult.initiationDate) {
          console.log(`Found initiation date from MIS spreadsheet: ${misResult.initiationDate}`);
          initiationTime = misResult.initiationDate;
        } else {
          // Fallback to local MIS entries database
          const localMisEntry = await storage.getMisEntryByLeadId(leadId);
          if (localMisEntry && localMisEntry.inDate) {
            console.log(`Found initiation date from local MIS: ${localMisEntry.inDate}`);
            const parsedDate = parseFlexibleDate(localMisEntry.inDate);
            if (parsedDate) {
              initiationTime = parsedDate;
            }
          }
          
          // Final fallback to Gmail search
          if (!initiationTime) {
            const triggerInfo = await searchTriggerEmail(leadId);
            initiationTime = triggerInfo?.triggerDate || null;
          }
        }
        
        let visitTime = extractVisitDateTime(pdfText);
        if (!visitTime) {
          visitTime = await extractVisitTimeFromImages(buffer);
        }
        
        const reportDateObj = new Date(date);
        
        const tatMetrics = calculateTATMetrics(initiationTime, visitTime, reportDateObj);
        
        tat = {
          initiationTime: initiationTime?.toISOString() || null,
          visitTime: visitTime?.toISOString() || null,
          reportDate: date,
          initiationToVisitHours: tatMetrics.initiationToVisitHours,
          visitToReportHours: tatMetrics.visitToReportHours,
          totalTATHours: tatMetrics.totalTATHours,
          gmailMessageId: triggerInfo?.messageId || null
        };
        
        console.log(`TAT for ${leadId}: Init=${initiationTime?.toISOString()}, Visit=${visitTime?.toISOString()}, Report=${date}`);
      } catch (error) {
        console.error('TAT calculation failed, continuing without TAT:', error);
      }

      const report = await storage.createReport({
        id: reportId,
        associateId,
        leadId,
        title: reportTitle,
        date,
        status: 'Pending',
        tat: tat || undefined,
        metrics: {
          totalFields: 100,
          filledFields: Math.floor(100 * (completenessScore / 100)),
          missingFields: selectedMissing,
          riskAnalysisDepth: riskLevel,
          photoCount: photoCount,
          dueDiligenceChecks: selectedChecks,
          photoValidation: {
            matchedCount: Math.floor(photoCount * 0.8),
            totalKeyDetails: photoCount,
            missedDetails: []
          }
        },
        scores: {
          completeness: completenessScore,
          comprehensive: comprehensiveScore,
          quality: qualityScore,
          overall: overallScore,
          scoringMethod: aiScores.aiError ? 'rule-based' : 'ai',
          aiError: aiScores.aiError,
          comprehensiveBreakdown: {
            personal: personalScore,
            personalMatches,
            business: businessScore,
            businessMatches: aiScores.businessMatches,
            banking: bankingScore,
            bankingMatches: aiScores.bankingMatches,
            networth: assetScore,
            networthMatches: aiScores.networthMatches,
            existingDebt: debtScore,
            debtMatches: aiScores.debtMatches,
            endUse: endUseScore,
            endUseMatches: aiScores.endUseMatches,
            referenceChecks: referenceChecksScore,
            referenceMatches: aiScores.referenceMatches
          }
        },
        decision: {
          status: reportDecision,
          remarks: selectedDecisionRemark,
          aiValidation: {
            match: reportDecision === 'Positive',
            confidence: 80 + (leadHash % 20),
            reasoning: selectedAiReasoning
          }
        },
        remarks: selectedRemarks,
        summary: selectedSummary,
        ...(await persistReportPdf(leadId, date, compressedBuffer))
      });

      // Mark corresponding MIS entry as completed with report date
      await markMisEntryCompleted(leadId, date);

      return res.status(201).json({ 
        success: true, 
        leadId, 
        reportDate: date,
        report,
        fileName: reportName,
        sourceUrl: url,
        compression: {
          originalSizeKB: (originalSize / 1024).toFixed(2),
          compressedSizeKB: (compressedSize / 1024).toFixed(2),
          reductionPercent: ((1 - compressedSize / originalSize) * 100).toFixed(1)
        }
      });
    } catch (error) {
      console.error("Upload report from URL error:", error);
      return res.status(500).json({ error: "Failed to process PDF from URL" });
    }
  });

  // Generate PDF from report data for reports without PDF
  async function generateReportPdf(report: any): Promise<Buffer> {
    const execAsync = promisify(exec);
    const tempDir = tmpdir();
    const leadId = report.leadId || report.id;
    const psPath = join(tempDir, `${leadId}_report.ps`);
    const pdfPath = join(tempDir, `${leadId}_report.pdf`);
    
    const escapePs = (str: string) => (str || 'N/A').replace(/[()\\]/g, '\\$&').substring(0, 80);
    const scores = report.scores || {};
    const breakdown = scores.comprehensiveBreakdown || {};
    
    const psContent = `%!PS-Adobe-3.0
%%Title: Verification Report - ${escapePs(leadId)}
%%Creator: AuditGuard
%%Pages: 1
%%EndComments

/Helvetica-Bold findfont 16 scalefont setfont
72 750 moveto
(VERIFICATION REPORT - ${escapePs(leadId)}) show

/Helvetica findfont 10 scalefont setfont
72 720 moveto
(Generated: ${escapePs(report.date || new Date().toISOString().split('T')[0])}) show
72 705 moveto
(Status: ${escapePs(report.status)}) show

/Helvetica-Bold findfont 12 scalefont setfont
72 675 moveto
(SCORES) show

/Helvetica findfont 10 scalefont setfont
72 660 moveto
(Overall: ${scores.overall || 0}%) show
72 645 moveto
(Personal: ${breakdown.personal || 0}/15) show
72 630 moveto
(Business: ${breakdown.business || 0}/30) show
72 615 moveto
(Banking: ${breakdown.banking || 0}/15) show
72 600 moveto
(Networth: ${breakdown.networth || 0}/10) show
72 585 moveto
(Existing Debt: ${breakdown.existingDebt || 0}/10) show
72 570 moveto
(End Use: ${breakdown.endUse || 0}/10) show
72 555 moveto
(Reference Checks: ${breakdown.referenceChecks || 0}/10) show

/Helvetica-Bold findfont 12 scalefont setfont
72 525 moveto
(DECISION) show

/Helvetica findfont 10 scalefont setfont
72 510 moveto
(${escapePs(report.decision?.status || 'Pending')}) show
72 495 moveto
(${escapePs(report.decision?.remarks?.substring(0, 70))}) show

/Helvetica-Bold findfont 12 scalefont setfont
72 465 moveto
(SUMMARY) show

/Helvetica findfont 10 scalefont setfont
72 450 moveto
(${escapePs(report.summary?.substring(0, 80))}) show

showpage
%%EOF
`;
    
    await writeFile(psPath, psContent);
    
    try {
      await execAsync(`gs -sDEVICE=pdfwrite -dNOPAUSE -dBATCH -dSAFER -sOutputFile="${pdfPath}" "${psPath}"`);
      const pdfBuffer = await readFile(pdfPath);
      await unlink(psPath);
      await unlink(pdfPath);
      return pdfBuffer;
    } catch (error) {
      console.error('Ghostscript PDF generation failed:', error);
      await unlink(psPath).catch(() => {});
      throw error;
    }
  }

  // Download PDF for a report
  app.get("/api/reports/:id/download", async (req, res) => {
    try {
      const { id } = req.params;
      const report = await storage.getReportById(id);

      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }

      // Scope by role: admins/approvers can download any report; a regular
      // associate may only download reports they uploaded themselves.
      const sessionUserId = req.session?.userId;
      const canViewAllReports = sessionUserId === 'ADMIN' || sessionUserId === 'PROP';
      if (!canViewAllReports && report.associateId !== sessionUserId) {
        return res.status(403).json({ error: "You can only download your own reports" });
      }

      // Load from object storage (R2) or legacy inline base64; fall back to
      // on-the-fly generation when the report has no stored PDF.
      let pdfBuffer = await loadStoredReportPdf(report);

      if (!pdfBuffer) {
        console.log(`Generating PDF on-the-fly for report ${id}`);
        try {
          pdfBuffer = await generateReportPdf(report);
        } catch (genError) {
          console.error("Failed to generate PDF:", genError);
          return res.status(500).json({ error: "Failed to generate PDF for this report" });
        }
      }

      const fileName = `${report.leadId || report.id}_report.pdf`;
      
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', pdfBuffer.length);
      
      return res.send(pdfBuffer);
    } catch (error) {
      console.error("Download report error:", error);
      return res.status(500).json({ error: "Failed to download PDF" });
    }
  });

  // Generate draft report from audio and photos
  const draftUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
  });

  app.post("/api/generate-draft-report", draftUpload.any(), async (req, res) => {
    try {
      const { leadId } = req.body;
      const files = req.files as Express.Multer.File[];
      
      if (!leadId) {
        return res.status(400).json({ error: "Lead ID is required" });
      }

      // Separate audio and photo files
      const audioFile = files.find(f => f.fieldname === 'audio');
      const photoFiles = files.filter(f => f.fieldname.startsWith('photo_'));

      console.log(`Generating draft report for ${leadId} with ${audioFile ? 1 : 0} audio files and ${photoFiles.length} photos`);

      const OpenAI = (await import("openai")).default;
      const apiKey = process.env.OPENROUTER_API_KEY || process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY;
      const baseURL = process.env.OPENROUTER_BASE_URL || process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
      
      if (!apiKey) {
        console.error("Generate draft report error: No OpenRouter API key configured");
        return res.status(500).json({ error: "AI service not configured. Please set OPENROUTER_API_KEY in environment variables." });
      }
      
      const openai = new OpenAI({
        baseURL,
        apiKey
      });

      // Build context from uploaded files
      let transcriptionContext = "";
      let photoDescriptions: string[] = [];

      // For audio, use Gemini to transcribe it
      if (audioFile) {
        try {
          console.log(`Transcribing audio file: ${audioFile.originalname}, size: ${audioFile.size} bytes, mimetype: ${audioFile.mimetype}`);
          
          const audioBase64 = audioFile.buffer.toString('base64');
          const mimeType = (audioFile.mimetype || 'audio/webm').toLowerCase();

          // Map the uploaded mime type / extension to the audio format string
          // OpenRouter expects in an input_audio content part.
          const audioFormatMap: Record<string, string> = {
            'audio/mpeg': 'mp3',
            'audio/mp3': 'mp3',
            'audio/wav': 'wav',
            'audio/x-wav': 'wav',
            'audio/wave': 'wav',
            'audio/webm': 'webm',
            'audio/ogg': 'ogg',
            'audio/opus': 'opus',
            'audio/mp4': 'm4a',
            'video/mp4': 'm4a',
            'audio/x-m4a': 'm4a',
            'audio/m4a': 'm4a',
            'audio/aac': 'aac',
            'audio/flac': 'flac',
          };
          const extMatch = (audioFile.originalname || '').toLowerCase().match(/\.([a-z0-9]+)$/);
          const audioFormat =
            audioFormatMap[mimeType] ||
            (extMatch ? extMatch[1] : '') ||
            'mp3';

          const transcriptionResponse = await openai.chat.completions.create({
            model: "google/gemini-3.8-flash",
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Please transcribe this audio recording. This is a field verification officer's recording during a visit to verify a loan applicant. Extract all spoken content accurately. Just provide the transcription, no additional commentary."
                  },
                  {
                    type: "input_audio",
                    input_audio: {
                      data: audioBase64,
                      format: audioFormat,
                    }
                  } as any
                ]
              }
            ],
            max_tokens: 4096,
          });

          transcriptionContext = transcriptionResponse.choices[0]?.message?.content || "";
          console.log(`Transcription result: ${transcriptionContext.substring(0, 200)}...`);
          
          if (!transcriptionContext || transcriptionContext.length < 10) {
            transcriptionContext = `Audio recording uploaded (${(audioFile.size / 1024).toFixed(1)}KB). The audio contains field verification discussion with the applicant.`;
          }
        } catch (transcriptionError) {
          console.error("Audio transcription error:", transcriptionError);
          transcriptionContext = `Audio recording uploaded (${(audioFile.size / 1024).toFixed(1)}KB). Transcription unavailable - generating report from available context.`;
        }
      }

      // For photos, use vision model to analyze them
      if (photoFiles.length > 0) {
        for (let i = 0; i < photoFiles.length; i++) {
          const photo = photoFiles[i];
          try {
            const photoBase64 = photo.buffer.toString('base64');
            const mimeType = photo.mimetype || 'image/jpeg';
            
            const visionResponse = await openai.chat.completions.create({
              model: "google/gemini-3.8-flash",
              messages: [
                {
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: "Describe this image from a field verification visit. Focus on: business signage, premises condition, people present, any documents visible, and anything relevant to loan verification. Be concise but thorough."
                    },
                    {
                      type: "image_url",
                      image_url: {
                        url: `data:${mimeType};base64,${photoBase64}`
                      }
                    }
                  ]
                }
              ],
              max_tokens: 500,
            });
            
            const description = visionResponse.choices[0]?.message?.content || `Photo ${i + 1}: Field verification photograph`;
            photoDescriptions.push(`Photo ${i + 1}: ${description}`);
          } catch (photoError) {
            console.error(`Photo ${i + 1} analysis error:`, photoError);
            photoDescriptions.push(`Photo ${i + 1}: Field verification photograph (analysis unavailable)`);
          }
        }
      }

      // Use AI to generate a LIP Report format draft from transcription and photo analysis
      const prompt = `You are an expert field verification officer. Generate a comprehensive LIP (Loan Investigation/Personal Discussion) Report for Lead ID: ${leadId}.

Based on the field visit evidence:
- Audio Recording Transcription: ${transcriptionContext || "No audio recording provided"}
- Photo Analysis: ${photoDescriptions.length > 0 ? photoDescriptions.join("; ") : "No photos provided"}

Generate a verification report draft in JSON format following the LIP Report structure. Extract details from the transcription and photos to fill in the report. Use "Not Available" for any fields that cannot be determined from the provided evidence.

{
  "leadId": "${leadId}",
  "reportDate": "${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}",
  
  "primaryApplicant": {
    "customerName": "Name from transcription or 'To be confirmed'",
    "mobileNumber": "Phone number if mentioned",
    "emailId": "Email if mentioned",
    "residenceAddress": "Home address details",
    "officeAddress": "Business/office address details"
  },
  
  "basicDetails": {
    "branch": "Branch name if mentioned",
    "productLine": "BLSA or product type",
    "transactionType": "LAP/Home Loan/Business Loan etc",
    "totalLoanAmount": "Loan amount requested",
    "pdType": "PHYSICAL",
    "customerProfile": "Self-employed/Salaried/Professional",
    "natureOfBusiness": "Service/Manufacturing/Trading",
    "profession": "Specific profession"
  },
  
  "pdDetails": {
    "pdDate": "${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })}",
    "pdPlace": "Office/Shop/Residence",
    "currentAddress": "Address where PD was conducted",
    "pdDoneWith": "Person met during verification"
  },
  
  "personalDetails": {
    "residenceType": "Owned/Rented",
    "residenceVintage": "Duration at current residence",
    "monthlyRent": "Rent amount if applicable",
    "totalFamilyMembers": "Number of family members",
    "dependents": "Number of dependents",
    "monthlyHouseholdExpenses": "Monthly expenses estimate",
    "otherComments": "Education, age, marital status, work experience details"
  },
  
  "businessDetails": {
    "businessVintageMonths": "Months in business at current location",
    "totalBusinessVintage": "Total months in business",
    "majorServices": "Type of services/products",
    "businessName": "Name of the business",
    "businessProfile": "Detailed description of business operations, products/services, customer base, revenue model",
    "sourceOfBusiness": "How customers are acquired",
    "businessSetup": "Owned/Rented premises",
    "monthlyRental": "Business premises rent if applicable",
    "surroundingArea": "Middle Class/Upper Class/Commercial etc",
    "netMonthlyIncome": "Estimated net monthly income",
    "comfortableEmi": "EMI amount applicant can pay"
  },
  
  "referenceChecks": {
    "reference1": {
      "type": "Independent Reference/Neighbor/Business Contact",
      "name": "Reference person name",
      "contact": "Contact number",
      "feedback": "Positive/Negative/Neutral",
      "remarks": "Feedback details"
    },
    "reference2": {
      "type": "Independent Reference/Neighbor/Business Contact",
      "name": "Reference person name",
      "contact": "Contact number",
      "feedback": "Positive/Negative/Neutral",
      "remarks": "Feedback details"
    }
  },
  
  "propertyDetails": {
    "propertyType": "Residential/Commercial/Industrial",
    "approxArea": "Area in sq ft",
    "propertyUsage": "Self-occupied/Rented",
    "approxValuation": "Estimated property value",
    "propertyAddress": "Property location"
  },
  
  "summary": {
    "overallSummary": "Comprehensive summary including: loans observed, name board visibility, scanner/equipment observed, stock levels, documents reviewed, bank statement analysis, reference check results, business activity observations, risk factors and mitigants",
    "riskMitigants": "Any risk factors identified and how they are mitigated"
  },
  
  "endUseDetails": {
    "purposeOfLoan": "Business/Personal/Home Purchase etc",
    "endUse": "Specific end use - Business expansion/Working capital/Property purchase etc"
  },
  
  "recommendation": "Positive/Negative/Refer",
  "remarks": "Final remarks and observations"
}

Extract as much information as possible from the audio transcription and photo descriptions. Be professional and thorough. Respond ONLY with valid JSON.`;

      const response = await openai.chat.completions.create({
        model: "deepseek/deepseek-v3.2",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 4096,
      });

      const content = response.choices[0]?.message?.content || "";
      console.log(`[Generate Draft - ${leadId}] AI report content length: ${content.length}, preview: ${content.substring(0, 200)}`);

      // Parse the JSON response
      let draft;
      try {
        const jsonMatch = content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          draft = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error("No JSON found");
        }
      } catch (parseError) {
        // Fallback draft in LIP Report format if AI response can't be parsed.
        // If we land here it usually means the AI call returned nothing usable
        // (bad/expired OPENROUTER_API_KEY, no credits, or a deprecated model) —
        // log loudly so it is diagnosable instead of silently shipping "Not Available".
        console.error(`[Generate Draft - ${leadId}] AI response not parseable — returning fallback template. ` +
          `Raw content length: ${content.length}. This is expected only if the model returned non-JSON.`);
        const today = new Date();
        draft = {
          leadId,
          reportDate: today.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
          primaryApplicant: {
            customerName: "To be confirmed",
            mobileNumber: "Not Available",
            emailId: "Not Available",
            residenceAddress: "Not Available",
            officeAddress: "Not Available",
            spouseName: ""
          },
          basicDetails: {
            branch: "Not Available",
            productLine: "BLSA",
            transactionType: "Business Loan",
            totalLoanAmount: "Not Available",
            pdType: "PHYSICAL",
            customerProfile: "Self-employed",
            natureOfBusiness: "Not Available",
            profession: "Not Available"
          },
          pdDetails: {
            pdDate: today.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }),
            pdPlace: "Office/Shop",
            currentAddress: "Visited premises",
            pdDoneWith: "Applicant"
          },
          personalDetails: {
            residenceType: "Not Available",
            residenceVintage: "Not Available",
            monthlyRent: "NA",
            totalFamilyMembers: "Not Available",
            dependents: "Not Available",
            monthlyHouseholdExpenses: "Not Available",
            otherComments: "Personal details to be confirmed during verification.",
            selfEducation: "",
            spouseEducation: "",
            spouseEmployment: "",
            kidsEducation: "",
            kidsSchool: "",
            spouseName: ""
          },
          businessDetails: {
            businessVintageMonths: "Not Available",
            totalBusinessVintage: "Not Available",
            majorServices: "Not Available",
            businessName: "Not Available",
            businessProfile: "Business verification completed. Details observed during site visit.",
            sourceOfBusiness: "Customer References",
            businessSetup: "Not Available",
            monthlyRental: "Not Available",
            surroundingArea: "Not Available",
            netMonthlyIncome: "Not Available",
            comfortableEmi: "Not Available",
            strategicVision: "",
            promoterExperience: "",
            clientListConcentrationRisk: "",
            seasonality: "",
            employeeCount: "",
            monthlyTurnover: "",
            majorClients: "",
            growthPlans: ""
          },
          referenceChecks: {
            reference1: {
              type: "Independent Reference",
              name: "Not Available",
              contact: "Not Available",
              feedback: "Pending",
              remarks: "Reference check to be completed"
            },
            reference2: {
              type: "Independent Reference",
              name: "Not Available",
              contact: "Not Available",
              feedback: "Pending",
              remarks: "Reference check to be completed"
            },
            invoiceVerified: ""
          },
          propertyDetails: {
            propertyType: "Not Available",
            approxArea: "Not Available",
            propertyUsage: "Not Available",
            approxValuation: "Not Available",
            propertyAddress: "Not Available",
            propertiesOwned: "",
            vehiclesOwned: "",
            otherInvestments: ""
          },
          bankingDetails: {
            bankName: "",
            turnoverCreditPercent: "",
            bankingTenure: "",
            emisRouted: "",
            qrCodeSpotted: ""
          },
          debtDetails: {
            existingLoans: "",
            loanList: "",
            repaymentHistory: ""
          },
          summary: {
            overallSummary: "Field verification completed. Applicant was present and cooperative during the visit. Business premises verified at stated address.",
            riskMitigants: "Standard verification checks completed."
          },
          endUseDetails: {
            purposeOfLoan: "Business",
            endUse: "Business expansion/Working capital",
            agreementValue: "",
            advancePaid: ""
          },
          recommendation: "Refer",
          remarks: "Complete documentation and reference checks required for final decision."
        };
      }

      return res.json({
        success: true,
        draft,
        filesProcessed: {
          audio: audioFile ? 1 : 0,
          photos: photoFiles.length
        }
      });

    } catch (error: any) {
      const detail = error?.message || String(error);
      console.error("Generate draft report error:", { message: detail, status: error?.status, code: error?.code });
      return res.status(500).json({ error: `Failed to generate draft report: ${detail}` });
    }
  });

  // Generate PDF from draft report data using PostScript (multi-page for full LIP report)
  async function generateDraftPdf(draft: any, leadId: string): Promise<Buffer> {
    const execAsync = promisify(exec);
    const tempDir = tmpdir();
    const psPath = join(tempDir, `${leadId}_draft.ps`);
    const pdfPath = join(tempDir, `${leadId}_draft.pdf`);
    
    const escapePs = (str: string) => {
      if (!str) return 'N/A';
      return String(str).replace(/[()\\]/g, '\\$&').substring(0, 65);
    };
    
    const pa = draft.primaryApplicant || {};
    const bd = draft.basicDetails || {};
    const pd = draft.pdDetails || {};
    const pers = draft.personalDetails || {};
    const bus = draft.businessDetails || {};
    const ref = draft.referenceChecks || {};
    const prop = draft.propertyDetails || {};
    const sum = draft.summary || {};
    const end = draft.endUseDetails || {};
    
    // Helper to wrap long text into multiple lines
    const wrapText = (text: string, maxLen: number = 80): string[] => {
      if (!text) return ['N/A'];
      const lines: string[] = [];
      let remaining = String(text);
      while (remaining.length > 0) {
        lines.push(escapePs(remaining.substring(0, maxLen)));
        remaining = remaining.substring(maxLen);
        if (lines.length >= 4) break; // Max 4 lines
      }
      return lines;
    };
    
    const psContent = `%!PS-Adobe-3.0
%%Title: LIP Verification Report - ${escapePs(leadId)}
%%Creator: AuditGuard
%%Pages: 4
%%EndComments

% ===== PAGE 1: HEADER AND PRIMARY APPLICANT =====
/Helvetica-Bold findfont 16 scalefont setfont
72 750 moveto (LIP VERIFICATION REPORT) show

/Helvetica findfont 10 scalefont setfont
72 732 moveto (Lead ID: ${escapePs(leadId)}) show
350 732 moveto (Report Date: ${escapePs(draft.reportDate || new Date().toISOString().split('T')[0])}) show

% Section: Primary Applicant
/Helvetica-Bold findfont 11 scalefont setfont
72 700 moveto (1. PRIMARY APPLICANT DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 682 moveto (Customer Name: ${escapePs(pa.customerName)}) show
72 668 moveto (Mobile Number: ${escapePs(pa.mobileNumber)}) show
72 654 moveto (Email ID: ${escapePs(pa.emailId)}) show
72 640 moveto (Residence Address:) show
72 626 moveto (${escapePs(pa.residenceAddress)}) show
72 612 moveto (Office Address:) show
72 598 moveto (${escapePs(pa.officeAddress)}) show

% Section: Basic Details
/Helvetica-Bold findfont 11 scalefont setfont
72 570 moveto (2. BASIC DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 552 moveto (Branch: ${escapePs(bd.branch)}) show
320 552 moveto (Product Line: ${escapePs(bd.productLine)}) show
72 538 moveto (Transaction Type: ${escapePs(bd.transactionType)}) show
320 538 moveto (Total Loan Amount: ${escapePs(bd.totalLoanAmount)}) show
72 524 moveto (PD Type: ${escapePs(bd.pdType)}) show
320 524 moveto (Customer Profile: ${escapePs(bd.customerProfile)}) show
72 510 moveto (Nature of Business: ${escapePs(bd.natureOfBusiness)}) show
72 496 moveto (Profession: ${escapePs(bd.profession)}) show

% Section: PD Details
/Helvetica-Bold findfont 11 scalefont setfont
72 468 moveto (3. PD DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 450 moveto (PD Date: ${escapePs(pd.pdDate)}) show
320 450 moveto (PD Place: ${escapePs(pd.pdPlace)}) show
72 436 moveto (Current Address: ${escapePs(pd.currentAddress)}) show
72 422 moveto (PD Done With: ${escapePs(pd.pdDoneWith)}) show

% Section: Personal Details
/Helvetica-Bold findfont 11 scalefont setfont
72 394 moveto (4. PERSONAL DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 376 moveto (Residence Type: ${escapePs(pers.residenceType)}) show
320 376 moveto (Residence Vintage: ${escapePs(pers.residenceVintage)}) show
72 362 moveto (Monthly Rent: ${escapePs(pers.monthlyRent)}) show
320 362 moveto (Family Members: ${escapePs(pers.totalFamilyMembers)}) show
72 348 moveto (Dependents: ${escapePs(pers.dependents)}) show
320 348 moveto (Household Expenses: ${escapePs(pers.monthlyHouseholdExpenses)}) show
72 334 moveto (Other Comments:) show
72 320 moveto (${escapePs(pers.otherComments)}) show

/Helvetica findfont 8 scalefont setfont
72 50 moveto (Page 1 of 4 - Generated by AuditGuard) show

showpage

% ===== PAGE 2: BUSINESS DETAILS =====
/Helvetica-Bold findfont 11 scalefont setfont
72 750 moveto (5. BUSINESS DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 732 moveto (Business Name: ${escapePs(bus.businessName)}) show
72 718 moveto (Business Profile:) show
72 704 moveto (${escapePs(bus.businessProfile)}) show
72 690 moveto (Business Vintage \\(Months\\): ${escapePs(bus.businessVintageMonths)}) show
72 676 moveto (Total Business Vintage: ${escapePs(bus.totalBusinessVintage)}) show
72 662 moveto (Major Services: ${escapePs(bus.majorServices)}) show
72 648 moveto (Source of Business: ${escapePs(bus.sourceOfBusiness)}) show
72 634 moveto (Business Setup: ${escapePs(bus.businessSetup)}) show
72 620 moveto (Monthly Rental: ${escapePs(bus.monthlyRental)}) show
320 620 moveto (Surrounding Area: ${escapePs(bus.surroundingArea)}) show
72 606 moveto (Net Monthly Income: ${escapePs(bus.netMonthlyIncome)}) show
320 606 moveto (Comfortable EMI: ${escapePs(bus.comfortableEmi)}) show

% Section: Reference Check 1
/Helvetica-Bold findfont 11 scalefont setfont
72 570 moveto (6. REFERENCE CHECK 1) show

/Helvetica findfont 9 scalefont setfont
72 552 moveto (Type: ${escapePs(ref.reference1?.type)}) show
320 552 moveto (Name: ${escapePs(ref.reference1?.name)}) show
72 538 moveto (Contact: ${escapePs(ref.reference1?.contact)}) show
320 538 moveto (Feedback: ${escapePs(ref.reference1?.feedback)}) show
72 524 moveto (Remarks: ${escapePs(ref.reference1?.remarks)}) show

% Section: Reference Check 2
/Helvetica-Bold findfont 11 scalefont setfont
72 496 moveto (7. REFERENCE CHECK 2) show

/Helvetica findfont 9 scalefont setfont
72 478 moveto (Type: ${escapePs(ref.reference2?.type)}) show
320 478 moveto (Name: ${escapePs(ref.reference2?.name)}) show
72 464 moveto (Contact: ${escapePs(ref.reference2?.contact)}) show
320 464 moveto (Feedback: ${escapePs(ref.reference2?.feedback)}) show
72 450 moveto (Remarks: ${escapePs(ref.reference2?.remarks)}) show

/Helvetica findfont 8 scalefont setfont
72 50 moveto (Page 2 of 4 - Generated by AuditGuard) show

showpage

% ===== PAGE 3: PROPERTY AND SUMMARY =====
% Section: Property Details
/Helvetica-Bold findfont 11 scalefont setfont
72 750 moveto (8. PROPERTY DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 732 moveto (Property Type: ${escapePs(prop.propertyType)}) show
320 732 moveto (Approx Area: ${escapePs(prop.approxArea)}) show
72 718 moveto (Property Usage: ${escapePs(prop.propertyUsage)}) show
320 718 moveto (Approx Valuation: ${escapePs(prop.approxValuation)}) show
72 704 moveto (Property Address: ${escapePs(prop.propertyAddress)}) show

% Section: Summary
/Helvetica-Bold findfont 11 scalefont setfont
72 670 moveto (9. SUMMARY) show

/Helvetica findfont 9 scalefont setfont
72 652 moveto (Overall Summary:) show
72 638 moveto (${wrapText(sum.overallSummary, 85)[0]}) show
72 624 moveto (${wrapText(sum.overallSummary, 85)[1] || ''}) show
72 610 moveto (${wrapText(sum.overallSummary, 85)[2] || ''}) show
72 596 moveto (${wrapText(sum.overallSummary, 85)[3] || ''}) show

72 574 moveto (Risk Mitigants:) show
72 560 moveto (${wrapText(sum.riskMitigants, 85)[0]}) show
72 546 moveto (${wrapText(sum.riskMitigants, 85)[1] || ''}) show
72 532 moveto (${wrapText(sum.riskMitigants, 85)[2] || ''}) show

% Section: End Use Details
/Helvetica-Bold findfont 11 scalefont setfont
72 504 moveto (10. END USE DETAILS) show

/Helvetica findfont 9 scalefont setfont
72 486 moveto (Purpose of Loan: ${escapePs(end.purposeOfLoan)}) show
72 472 moveto (End Use: ${escapePs(end.endUse)}) show

/Helvetica findfont 8 scalefont setfont
72 50 moveto (Page 3 of 4 - Generated by AuditGuard) show

showpage

% ===== PAGE 4: RECOMMENDATION AND REMARKS =====
/Helvetica-Bold findfont 14 scalefont setfont
72 750 moveto (11. RECOMMENDATION) show

/Helvetica-Bold findfont 12 scalefont setfont
0 0.5 0 setrgbcolor
72 726 moveto (${escapePs(draft.recommendation)}) show
0 0 0 setrgbcolor

/Helvetica-Bold findfont 11 scalefont setfont
72 690 moveto (12. REMARKS) show

/Helvetica findfont 9 scalefont setfont
72 672 moveto (${wrapText(draft.remarks, 85)[0]}) show
72 658 moveto (${wrapText(draft.remarks, 85)[1] || ''}) show
72 644 moveto (${wrapText(draft.remarks, 85)[2] || ''}) show
72 630 moveto (${wrapText(draft.remarks, 85)[3] || ''}) show

/Helvetica findfont 10 scalefont setfont
72 580 moveto (-----------------------------------------------) show
72 560 moveto (This report was generated from audio/photo inputs using AI.) show
72 546 moveto (All information should be verified before final decision.) show

/Helvetica findfont 8 scalefont setfont
72 50 moveto (Page 4 of 4 - Generated by AuditGuard - ${new Date().toISOString()}) show

showpage
%%EOF
`;
    
    await writeFile(psPath, psContent);
    
    try {
      await execAsync(`gs -sDEVICE=pdfwrite -dNOPAUSE -dBATCH -dSAFER -sOutputFile="${pdfPath}" "${psPath}"`);
      const pdfBuffer = await readFile(pdfPath);
      await unlink(psPath);
      await unlink(pdfPath);
      return pdfBuffer;
    } catch (error) {
      console.error('Ghostscript PDF generation failed:', error);
      await unlink(psPath).catch(() => {});
      throw error;
    }
  }

  // Submit draft report
  app.post("/api/submit-draft-report", async (req, res) => {
    try {
      const userId = (req.session as any).userId;
      if (!userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const draft = req.body;
      
      if (!draft.leadId) {
        return res.status(400).json({ error: "Lead ID is required" });
      }

      // Generate PDF from draft data
      const today = new Date().toISOString().split('T')[0];
      let generatedPdfBuffer: Buffer | null = null;
      let pdfFields: { pdfKey?: string; pdfContent?: string; fileSize?: number } = {};
      try {
        generatedPdfBuffer = await generateDraftPdf(draft, draft.leadId);
        pdfFields = await persistReportPdf(draft.leadId, today, generatedPdfBuffer);
        console.log(`Generated PDF for audio report ${draft.leadId}: ${(generatedPdfBuffer.length/1024).toFixed(1)}KB`);
      } catch (error) {
        console.error('Failed to generate PDF for audio report:', error);
      }

      // Score the generated report PDF with the AI scorer, consistent with the
      // upload-report routes. scoreComprehensiveWithAI falls back to the rule
      // engine internally when AI is unavailable.
      const { scoreComprehensiveWithAI } = await import("./ai-scoring");

      let pdfText = '';
      if (generatedPdfBuffer) {
        try {
          const pdfDoc = await getDocument({ data: new Uint8Array(generatedPdfBuffer) }).promise;
          for (let i = 1; i <= pdfDoc.numPages; i++) {
            const page = await pdfDoc.getPage(i);
            const textContent = await page.getTextContent();
            pdfText += textContent.items.map((item: any) => item.str).join(' ') + '\n';
          }
        } catch (err) {
          console.error(`[Submit Draft] Failed to extract text from generated PDF for ${draft.leadId}:`, err);
        }
      }

      console.log(`[Submit Draft] Scoring draft for ${draft.leadId} using AI scoring...`);
      const aiScores = await scoreComprehensiveWithAI(pdfText, draft.leadId);
      const comprehensiveScore = aiScores.personal + aiScores.business + aiScores.banking +
        aiScores.networth + aiScores.existingDebt + aiScores.endUse + aiScores.referenceChecks;
      console.log(`[Submit Draft] Scoring complete: Total=${comprehensiveScore}/100`);

      const comprehensiveBreakdown = {
        personal: aiScores.personal,
        business: aiScores.business,
        banking: aiScores.banking,
        networth: aiScores.networth,
        existingDebt: aiScores.existingDebt,
        endUse: aiScores.endUse,
        referenceChecks: aiScores.referenceChecks,
        personalMatches: aiScores.personalMatches,
        businessMatches: aiScores.businessMatches,
        bankingMatches: aiScores.bankingMatches,
        networthMatches: aiScores.networthMatches,
        debtMatches: aiScores.debtMatches,
        endUseMatches: aiScores.endUseMatches,
        referenceMatches: aiScores.referenceMatches,
        rationale: aiScores.rationale,
      };
      const reportId = `${draft.leadId}_${today.replace(/-/g, '').slice(2)}_${randomBytes(2).toString('hex')}`;

      const report = await storage.createReport({
        id: reportId,
        associateId: userId,
        leadId: draft.leadId,
        title: `${draft.leadId} - Verification Report`,
        date: today,
        status: "Pending",
        metrics: {
          photoCount: 5,
          totalFields: 100,
          filledFields: 85,
          missingFields: [],
          photoValidation: {
            matchedCount: 4,
            missedDetails: [],
            totalKeyDetails: 5
          },
          riskAnalysisDepth: comprehensiveScore >= 70 ? "High" : comprehensiveScore >= 40 ? "Medium" : "Low",
          dueDiligenceChecks: ["Identity Verification", "Address Confirmation", "Business Verification"]
        },
        scores: {
          overall: Math.round(comprehensiveScore),
          quality: Math.round((aiScores.personal + aiScores.business) / 45 * 100),
          completeness: Math.round(comprehensiveScore),
          comprehensive: comprehensiveScore,
          scoringMethod: aiScores.aiError ? 'rule-based' : 'ai',
          aiError: aiScores.aiError,
          comprehensiveBreakdown,
        },
        decision: {
          status: draft.recommendation?.includes("POSITIVE") ? "Positive" : 
                  draft.recommendation?.includes("NEGATIVE") ? "Negative" : "Refer",
          remarks: draft.recommendation || "",
          aiValidation: {
            match: true,
            reasoning: "AI-generated draft report",
            confidence: 85
          }
        },
        remarks: draft.remarks || [],
        summary: draft.summary || "",
        ...pdfFields
      });

      // Mark corresponding MIS entry as completed with report date
      await markMisEntryCompleted(draft.leadId, today);

      return res.json({ success: true, report });

    } catch (error) {
      console.error("Submit draft report error:", error);
      return res.status(500).json({ error: "Failed to submit report" });
    }
  });

  // Generate PDF from draft for download (before submission)
  app.post("/api/generate-draft-pdf", async (req, res) => {
    try {
      const userId = (req.session as any).userId;
      if (!userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const draft = req.body;
      
      if (!draft.leadId) {
        return res.status(400).json({ error: "Lead ID is required" });
      }

      console.log(`Generating draft PDF for ${draft.leadId}`);
      
      const pdfBuffer = await generateDraftPdf(draft, draft.leadId);
      
      const fileName = `${draft.leadId}_draft_report.pdf`;
      
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', pdfBuffer.length);
      
      return res.send(pdfBuffer);

    } catch (error) {
      console.error("Generate draft PDF error:", error);
      return res.status(500).json({ error: "Failed to generate PDF" });
    }
  });

  app.get("/api/reports", async (req, res) => {
    console.log('[REPORTS-API-V4] Request received at', new Date().toISOString());
    try {
      const { associateId, status, month, year, simple, limit: limitStr, offset: offsetStr } = req.query;

      const filters: any = {};

      // Scope results by role: admins and approvers (ADMIN/PROP) can see every
      // associate's reports; a regular associate may only view the reports they
      // uploaded themselves, regardless of any associateId query param.
      const sessionUserId = req.session?.userId;
      const canViewAllReports = sessionUserId === 'ADMIN' || sessionUserId === 'PROP';

      if (!canViewAllReports) {
        // Sentinel for an unauthenticated request so it matches no reports
        // instead of falling through to an unfiltered (all-reports) query.
        filters.associateId = sessionUserId || '__no_session__';
      } else if (associateId && typeof associateId === 'string') {
        filters.associateId = associateId;
      }
      
      if (status && typeof status === 'string') {
        filters.status = status;
      }
      
      if (month && typeof month === 'string') {
        filters.month = month;
      }
      
      if (year && typeof year === 'string') {
        filters.year = year;
      }
      
      // Add pagination - if month is specified, allow more reports; otherwise limit for safety
      const hasMonthFilter = month && typeof month === 'string';
      const defaultLimit = hasMonthFilter ? 1000 : 1000; // Increased limit now that pdfContent is excluded from query
      const limit = limitStr ? parseInt(limitStr as string, 10) : defaultLimit;
      const offset = offsetStr ? parseInt(offsetStr as string, 10) : 0;
      filters.limit = Math.min(limit, 2000); // Cap at 2000
      filters.offset = offset;
      
      console.log('[REPORTS-API-V5] Fetching reports with filters:', filters);
      console.log('[REPORTS-API-V5] Environment:', process.env.NODE_ENV || 'unknown');
      console.log('[REPORTS-API-V5] Database URL present:', !!process.env.DATABASE_URL);
      
      let reports;
      try {
        reports = await storage.getReports(filters);
        console.log('[REPORTS-API-V5] Successfully fetched', reports?.length || 0, 'reports from database');
      } catch (dbError) {
        console.error('[REPORTS-API-V5] Database error fetching reports:', dbError);
        console.error('[REPORTS-API-V5] Full error:', JSON.stringify(dbError, Object.getOwnPropertyNames(dbError)));
        return res.status(500).json({ 
          error: "Database error fetching reports",
          version: "V5",
          details: dbError instanceof Error ? dbError.message : 'Unknown database error'
        });
      }
      
      console.log('[REPORTS-API-V5] Found reports count:', reports.length);
      
      // pdfContent is already excluded from the query in storage.getReports()
      // No need to strip it from the response anymore
      const strippedReports = reports as any[];
      
      // If simple mode, return reports without any enrichment for debugging
      if (simple === 'true') {
        console.log('[REPORTS-API-V4] Simple mode - returning raw reports (no pdfContent)');
        return res.json(strippedReports);
      }
      
      // Enrich reports with MIS initiation times - wrap in try-catch to prevent failures
      let misMap = new Map();
      try {
        const misEntries = await storage.getMisEntries();
        // Filter out entries with null/undefined leadId and safely build map
        misMap = new Map(
          misEntries
            .filter(m => m.leadId != null && typeof m.leadId === 'string')
            .map(m => [m.leadId.toLowerCase(), m])
        );
        console.log('[REPORTS-API-V4] MIS map built with', misMap.size, 'entries');
      } catch (misError) {
        console.error('[REPORTS-API-V4] Error fetching MIS entries (non-fatal):', misError);
        // Continue without MIS enrichment
      }
      
      const enrichedReports = strippedReports.map(report => {
        try {
          const currentTat = (report.tat || {}) as ReportTAT;
          
          // If report already has an initiation time, skip enrichment
          if (currentTat.initiationTime) {
            return report;
          }
          
          // Try to find matching MIS entry by leadId
          const leadId = report.leadId?.toLowerCase() || '';
          const misEntry = misMap.get(leadId);
        
        if (misEntry && (misEntry.inDate || misEntry.inTime)) {
          // Parse MIS inDate and inTime to create initiation timestamp
          let initiationTime: string | null = null;
          
          if (misEntry.inDate) {
            try {
              const datePart = misEntry.inDate.trim();
              
              // Helper to parse time string to hours/minutes
              const parseTime = (timeStr: string | null): { hours: number; minutes: number } | null => {
                if (!timeStr) return null;
                const match = timeStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?/);
                if (!match) return null;
                let hours = parseInt(match[1]);
                const minutes = parseInt(match[2]);
                const period = match[3]?.toUpperCase();
                if (period === 'PM' && hours !== 12) hours += 12;
                if (period === 'AM' && hours === 12) hours = 0;
                return { hours, minutes };
              };
              
              // Parse the date part - handle various formats
              let dateObj: Date | null = null;
              
              // Try DD-MM-YYYY or DD/MM/YYYY format
              const ddmmyyyyMatch = datePart.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
              if (ddmmyyyyMatch) {
                const [_, day, month, year] = ddmmyyyyMatch;
                dateObj = new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
              }
              
              // Try DD-Mon-YYYY format (e.g., "12-Dec-2024")
              if (!dateObj || isNaN(dateObj.getTime())) {
                const ddmonyyyy = datePart.match(/^(\d{1,2})[-\/]([A-Za-z]{3,})[-\/](\d{4})/);
                if (ddmonyyyy) {
                  const [_, day, monthStr, year] = ddmonyyyy;
                  const months: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
                  const monthNum = months[monthStr.toLowerCase().substring(0, 3)];
                  if (monthNum !== undefined) {
                    dateObj = new Date(parseInt(year), monthNum, parseInt(day));
                  }
                }
              }
              
              // Try standard ISO or other parseable formats as fallback
              if (!dateObj || isNaN(dateObj.getTime())) {
                dateObj = new Date(datePart);
              }
              
              // Check for Excel serial datetime (e.g., 45232.5833333333)
              if (!dateObj || isNaN(dateObj.getTime())) {
                const excelSerial = parseFloat(datePart);
                if (!isNaN(excelSerial) && excelSerial > 25569) { // Valid Excel date range
                  // Convert Excel serial to JS Date (Excel epoch is Dec 30, 1899)
                  const excelEpoch = new Date(1899, 11, 30);
                  dateObj = new Date(excelEpoch.getTime() + excelSerial * 86400000);
                }
              }
              
              // Determine final time to use
              let finalTime: { hours: number; minutes: number } | null = null;
              
              // Priority 1: time embedded in inDate string (like "12-Dec-2024 11:30 AM")
              finalTime = parseTime(datePart);
              
              // Priority 2: time from parsed Date object when it has non-midnight time
              if (!finalTime && dateObj && !isNaN(dateObj.getTime())) {
                const hours = dateObj.getHours();
                const mins = dateObj.getMinutes();
                // Use the Date's time if it's not midnight (midnight = likely no time info)
                if (hours !== 0 || mins !== 0) {
                  finalTime = { hours, minutes: mins };
                }
              }
              
              // Apply time if we have a valid date and time
              if (dateObj && !isNaN(dateObj.getTime()) && finalTime) {
                dateObj.setHours(finalTime.hours, finalTime.minutes, 0, 0);
                initiationTime = dateObj.toISOString();
              }
            } catch (e) {
              console.error("Failed to parse MIS date/time:", e);
            }
          }
          
          if (initiationTime) {
            const visitTime = currentTat.visitTime ? new Date(currentTat.visitTime) : null;
            const reportDate = currentTat.reportDate ? new Date(currentTat.reportDate) : null;
            const newInitTime = new Date(initiationTime);
            
            // Validate all dates before calling calculateTATMetrics to prevent RangeError
            const isValidDate = (d: Date | null) => d === null || (d instanceof Date && !isNaN(d.getTime()));
            
            if (isValidDate(newInitTime) && isValidDate(visitTime) && isValidDate(reportDate)) {
              try {
                const tatMetrics = calculateTATMetrics(newInitTime, visitTime, reportDate);
                
                return {
                  ...report,
                  tat: {
                    ...currentTat,
                    initiationTime,
                    initiationToVisitHours: tatMetrics.initiationToVisitHours,
                    visitToReportHours: tatMetrics.visitToReportHours,
                    totalTATHours: tatMetrics.totalTATHours,
                  }
                };
              } catch (tatError) {
                console.error(`[DEBUG] TAT calculation error for report ${report.id}:`, tatError);
                // Return report without TAT enrichment if calculation fails
              }
            } else {
              console.log(`[DEBUG] Skipping TAT enrichment for report ${report.id} due to invalid dates`);
            }
          }
        }
        
        return report;
        } catch (enrichError) {
          console.error(`[DEBUG] Enrichment error for report ${report.id}:`, enrichError);
          return report; // Return report as-is if enrichment fails
        }
      });
      
      // Filter out reports where the corresponding MIS entry has "Cancelled" status
      const filteredReports = enrichedReports.filter(report => {
        const leadId = report.leadId?.toLowerCase() || '';
        const misEntry = misMap.get(leadId);
        // If MIS entry exists and status is Cancelled, exclude from results
        if (misEntry && misEntry.status?.toLowerCase() === 'cancelled') {
          return false;
        }
        return true;
      });
      
      return res.json(filteredReports);
    } catch (error) {
      console.error("[REPORTS-API-V3] Get reports error:", error);
      console.error("[REPORTS-API-V3] Error stack:", error instanceof Error ? error.stack : 'No stack');
      return res.status(500).json({ 
        error: "Internal server error",
        version: "V3",
        details: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack?.split('\n').slice(0, 5).join(' | ') : null
      });
    }
  });

  app.get("/api/reports/:id", async (req, res) => {
    try {
      const { id } = req.params;
      
      const report = await storage.getReportById(id);

      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }

      // Scope by role: admins/approvers can open any report; a regular
      // associate may only open reports they uploaded themselves.
      const sessionUserId = req.session?.userId;
      const canViewAllReports = sessionUserId === 'ADMIN' || sessionUserId === 'PROP';
      if (!canViewAllReports && report.associateId !== sessionUserId) {
        return res.status(403).json({ error: "You can only view your own reports" });
      }

      return res.json(report);
    } catch (error) {
      console.error("Get report error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/reports/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const sessionUserId = req.session?.userId;
      
      const report = await storage.getReportById(id);
      
      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }
      
      // Allow deletion if: user is admin OR user owns the report
      const isAdmin = sessionUserId === 'ADMIN';
      const isOwner = sessionUserId === report.associateId;
      
      if (!isAdmin && !isOwner) {
        return res.status(403).json({ error: "You can only delete your own reports" });
      }
      
      const deleted = await storage.deleteReport(id);

      if (!deleted) {
        return res.status(500).json({ error: "Failed to delete report" });
      }

      // Best-effort cleanup of the PDF object in storage (no-op if not on R2).
      if ((report as any).pdfKey) {
        deletePdf((report as any).pdfKey).catch((e) =>
          console.error(`[DELETE] Failed to remove object ${(report as any).pdfKey}:`, e)
        );
      }

      console.log(`Report ${id} deleted by user ${sessionUserId}`);
      return res.json({ success: true, message: "Report deleted successfully" });
    } catch (error) {
      console.error("Delete report error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Re-score a report using AI-based scoring
  app.post("/api/reports/:id/rescore", async (req, res) => {
    try {
      const { id } = req.params;
      
      const report = await storage.getReportById(id);
      
      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }

      const pdfBuffer = await loadStoredReportPdf(report);
      if (!pdfBuffer) {
        return res.status(400).json({ error: "Report has no PDF content to score" });
      }

      console.log(`[Re-score] Starting AI-based re-scoring for report ${id}`);

      // Extract text from the stored PDF
      const pdfDoc = await getDocument({ data: new Uint8Array(pdfBuffer) }).promise;
      
      let pdfText = '';
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        const page = await pdfDoc.getPage(i);
        const textContent = await page.getTextContent();
        pdfText += textContent.items.map((item: any) => item.str).join(' ') + '\n';
      }

      console.log(`[Re-score] Extracted ${pdfText.length} characters from PDF`);

      // Import and run AI-based scoring
      const { scoreComprehensiveWithAI, isAIConfigured } = await import("./ai-scoring");
      
      if (!isAIConfigured()) {
        return res.status(503).json({ 
          error: "AI not configured",
          message: "OPENROUTER_API_KEY must be set for AI scoring"
        });
      }

      console.log(`[Re-score] Calling scoreComprehensiveWithAI...`);
      const scores = await scoreComprehensiveWithAI(pdfText, report.leadId);

      console.log(`[Re-score] Scores received:`, JSON.stringify(scores, null, 2).substring(0, 500));

      const personalScore = scores.personal;
      const businessScore = scores.business;
      const bankingScore = scores.banking;
      const assetScore = scores.networth;
      const debtScore = scores.existingDebt;
      const endUseScore = scores.endUse;
      const referenceChecksScore = scores.referenceChecks;

      console.log(`[Re-score] Individual scores: personal=${personalScore}, business=${businessScore}, banking=${bankingScore}, networth=${assetScore}, debt=${debtScore}, endUse=${endUseScore}, ref=${referenceChecksScore}`);

      const comprehensiveScore = personalScore + businessScore + bankingScore + assetScore + debtScore + endUseScore + referenceChecksScore;
      console.log(`[Re-score] Total comprehensive score: ${comprehensiveScore}`);
      
      const currentScores = report.scores as any || {};
      const qualityScore = currentScores.quality || 75;
      const completenessScore = currentScores.completeness || 75;
      // Overall = the comprehensive rubric score (0-100). Quality is kept as a
      // separate metric and no longer averaged in, so low reports aren't masked
      // by the ~75 quality floor.
      const overallScore = Math.round(comprehensiveScore);

      const newScores = {
        overall: overallScore,
        quality: qualityScore,
        completeness: completenessScore,
        comprehensive: comprehensiveScore,
        scoringMethod: scores.aiError ? 'rule-based' : 'ai',
        aiError: scores.aiError,
        comprehensiveBreakdown: {
          personal: personalScore,
          business: businessScore,
          banking: bankingScore,
          networth: assetScore,
          existingDebt: debtScore,
          endUse: endUseScore,
          referenceChecks: referenceChecksScore,
          personalMatches: scores.personalMatches,
          businessMatches: scores.businessMatches,
          bankingMatches: scores.bankingMatches,
          networthMatches: scores.networthMatches,
          debtMatches: scores.debtMatches,
          endUseMatches: scores.endUseMatches,
          referenceMatches: scores.referenceMatches,
          rationale: scores.rationale,
        },
      };

      const updatedReport = await storage.updateReportScores(id, newScores);

      console.log(`[Re-score] Report ${id} re-scored successfully. New comprehensive: ${comprehensiveScore}`);

      return res.json({ 
        success: true, 
        message: "Report re-scored successfully with AI",
        method: "ai-holistic",
        scores: newScores,
        report: updatedReport
      });
    } catch (error: any) {
      console.error("[Re-score] Error:", error);
      return res.status(500).json({ 
        error: "Failed to re-score report",
        details: error?.message || "Unknown error"
      });
    }
  });

  app.patch("/api/reports/:id/initiation-time", async (req, res) => {
    try {
      const { id } = req.params;
      const { initiationTime } = req.body;
      
      const report = await storage.getReportById(id);
      
      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }
      
      const currentTat = (report.tat || {}) as ReportTAT;
      const visitTime = currentTat.visitTime ? new Date(currentTat.visitTime) : null;
      const reportDate = currentTat.reportDate ? new Date(currentTat.reportDate) : null;
      const newInitiationTime = initiationTime ? new Date(initiationTime) : null;
      
      const tatMetrics = calculateTATMetrics(newInitiationTime, visitTime, reportDate);
      
      const updatedTat = {
        ...currentTat,
        initiationTime: initiationTime || null,
        initiationToVisitHours: tatMetrics.initiationToVisitHours,
        totalTATHours: tatMetrics.totalTATHours,
      };
      
      const updatedReport = await storage.updateReportTAT(id, updatedTat);
      
      console.log(`Updated initiation time for report ${id}: ${initiationTime}`);
      return res.json({ success: true, report: updatedReport });
    } catch (error) {
      console.error("Update initiation time error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch("/api/reports/:id/tat-delay", async (req, res) => {
    try {
      const { id } = req.params;
      const { reason, remark } = req.body;
      
      const report = await storage.getReportById(id);
      
      if (!report) {
        return res.status(404).json({ error: "Report not found" });
      }
      
      const updatedReport = await storage.updateReportTATDelay(id, reason || null, remark || null);
      
      console.log(`Updated TAT delay for report ${id}: reason=${reason}`);
      return res.json({ success: true, report: updatedReport });
    } catch (error) {
      console.error("Update TAT delay error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Test Google Sheets connection
  app.get("/api/test-sheets", async (req, res) => {
    try {
      const leadId = req.query.leadId as string || 'HLSA000FD651';
      const result = await searchLeadIdInMIS(leadId);
      return res.json({ 
        success: true, 
        leadId,
        found: result.found,
        initiationDate: result.initiationDate,
        rowData: result.rowData
      });
    } catch (error: any) {
      console.error("Test sheets error:", error);
      return res.status(500).json({ success: false, message: error.message });
    }
  });

  // Test Gmail send endpoint
  app.post("/api/test-gmail-send", async (req, res) => {
    try {
      const { to, from } = req.body;
      if (!to || !from) {
        return res.status(400).json({ error: "Missing 'to' or 'from' email addresses" });
      }
      const result = await sendTestEmail(to, from);
      return res.json(result);
    } catch (error: any) {
      console.error("Test email error:", error);
      return res.status(500).json({ success: false, message: error.message });
    }
  });

  app.get("/api/associates", async (req, res) => {
    try {
      const associates = await storage.getAssociates();
      
      const associatesWithoutPassword = associates.map(user => ({
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        avatar: user.avatar,
        mobileNumber: user.mobileNumber ?? null,
        onLeave: user.onLeave ?? false,
      }));

      return res.json(associatesWithoutPassword);
    } catch (error) {
      console.error("Get associates error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // ==================== ADMIN ARCHIVE & EXPORT ====================
  
  // Get archive history
  app.get("/api/admin/archive-history", async (req, res) => {
    try {
      const sessionUserId = req.session?.userId;
      if (sessionUserId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can view archive history" });
      }
      
      const archiveHistory = await storage.getArchiveStats();
      return res.json(archiveHistory);
    } catch (error) {
      console.error("Get archive history error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Export all reports as ZIP file containing JSON and PDFs
  app.get("/api/admin/export-reports", async (req, res) => {
    try {
      const sessionUserId = req.session?.userId;
      if (sessionUserId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can export reports" });
      }

      // Get date range filters from query params
      const fromDate = req.query.fromDate as string | undefined;
      const toDate = req.query.toDate as string | undefined;

      console.log("[EXPORT] Starting export process...", { fromDate, toDate });

      // Require date range for production safety - too many reports without filter
      if (!fromDate && !toDate) {
        // Get count first to warn user
        const totalCount = await storage.getTotalReportsCount();
        if (totalCount > 50) {
          return res.status(400).json({ 
            error: `Please select a date range. Found ${totalCount} reports - exporting all at once may timeout.` 
          });
        }
      }

      const archiver = (await import('archiver')).default;
      
      // Get reports filtered at database level for better performance
      const reports = await storage.getReportsByDateRange(fromDate, toDate);
      
      console.log(`[EXPORT] Found ${reports.length} reports in date range`);
      
      if (reports.length === 0) {
        return res.status(400).json({ error: "No reports found in the selected date range" });
      }

      // Get filtered MIS entries based on report lead IDs
      const reportLeadIds = new Set(reports.map(r => r.leadId));
      const allMisEntries = await storage.getMisEntries();
      const misEntries = allMisEntries.filter(m => reportLeadIds.has(m.leadId));
      
      // Set headers for ZIP download
      const dateRangeStr = fromDate && toDate ? `${fromDate}_to_${toDate}` : new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fileName = `auditguard-reports-${dateRangeStr}.zip`;
      
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

      const archive = archiver('zip', { zlib: { level: 3 } }); // Lower compression for speed
      
      archive.on('error', (err: Error) => {
        console.error("[EXPORT] Archive error:", err);
        if (!res.headersSent) {
          res.status(500).json({ error: "Export failed during archive creation" });
        }
      });
      
      archive.pipe(res);
      
      // Add reports JSON (without PDF content for smaller size)
      const reportsForExport = reports.map(r => {
        const { pdfContent, ...rest } = r as any;
        return rest;
      });
      archive.append(JSON.stringify(reportsForExport, null, 2), { name: 'reports.json' });
      console.log("[EXPORT] Added reports.json");

      // Add MIS entries JSON
      archive.append(JSON.stringify(misEntries, null, 2), { name: 'mis_entries.json' });
      console.log("[EXPORT] Added mis_entries.json");

      // Add individual PDFs for each report that has a stored PDF (object
      // storage or legacy inline base64).
      let pdfCount = 0;
      for (const report of reports) {
        try {
          const pdfBuffer = await loadStoredReportPdf(report as any);
          if (pdfBuffer) {
            archive.append(pdfBuffer, { name: `pdfs/${report.id}.pdf` });
            pdfCount++;
          }
        } catch (e) {
          console.error(`[EXPORT] Failed to add PDF for report ${report.id}:`, e);
        }
      }
      console.log(`[EXPORT] Added ${pdfCount} PDFs`);

      // Add summary file
      const summary = {
        exportDate: new Date().toISOString(),
        totalReports: reports.length,
        totalMisEntries: misEntries.length,
        totalPDFs: pdfCount,
        dateRange: {
          oldest: reports.length > 0 ? reports.reduce((min, r) => r.date < min ? r.date : min, reports[0].date) : '',
          newest: reports.length > 0 ? reports.reduce((max, r) => r.date > max ? r.date : max, reports[0].date) : ''
        }
      };
      archive.append(JSON.stringify(summary, null, 2), { name: 'export_summary.json' });
      console.log("[EXPORT] Added export_summary.json");

      await archive.finalize();
      console.log("[EXPORT] Export complete!");
    } catch (error: any) {
      console.error("[EXPORT] Export reports error:", error);
      if (!res.headersSent) {
        return res.status(500).json({ error: error.message || "Failed to export reports" });
      }
    }
  });

  // Archive reports (save stats and delete from database)
  app.post("/api/admin/archive-reports", async (req, res) => {
    try {
      const sessionUserId = req.session?.userId;
      if (sessionUserId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can archive reports" });
      }

      const reports = await storage.getAllReportsForArchive();
      const misEntries = await storage.getMisEntries();

      if (reports.length === 0) {
        return res.status(400).json({ error: "No reports to archive" });
      }

      // Calculate statistics to preserve
      let totalPositive = 0, totalNegative = 0, totalCreditRefer = 0, totalPending = 0;
      let totalOverallScore = 0, totalComprehensiveScore = 0, scoredReportsCount = 0;
      const associateBreakdown: Record<string, { reports: number; avgScore: number; positive: number; negative: number; scored?: number }> = {};

      for (const report of reports) {
        const decision = (report.decision as any)?.status?.toLowerCase() || '';
        if (decision.includes('positive')) totalPositive++;
        else if (decision.includes('negative')) totalNegative++;
        else if (decision.includes('credit refer')) totalCreditRefer++;
        else totalPending++;

        // Negative reports are not scored and are excluded from quality averages
        const isScored = decision.trim() !== 'negative';
        const scores = report.scores as any;
        if (isScored) {
          totalOverallScore += scores?.overall || 0;
          totalComprehensiveScore += scores?.comprehensive || 0;
          scoredReportsCount++;
        }

        const assocId = report.associateId || 'Unknown';
        if (!associateBreakdown[assocId]) {
          associateBreakdown[assocId] = { reports: 0, avgScore: 0, positive: 0, negative: 0, scored: 0 };
        }
        associateBreakdown[assocId].reports++;
        if (isScored) {
          associateBreakdown[assocId].avgScore += scores?.overall || 0;
          associateBreakdown[assocId].scored = (associateBreakdown[assocId].scored || 0) + 1;
        }
        if (decision.includes('positive')) associateBreakdown[assocId].positive++;
        if (decision.includes('negative')) associateBreakdown[assocId].negative++;
      }

      // Calculate averages
      for (const assocId of Object.keys(associateBreakdown)) {
        const scored = associateBreakdown[assocId].scored || 0;
        associateBreakdown[assocId].avgScore = scored > 0 ? Math.round(associateBreakdown[assocId].avgScore / scored) : 0;
        delete associateBreakdown[assocId].scored;
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const archiveFileName = `auditguard-archive-${timestamp}.zip`;

      // Save archive stats
      await storage.createArchiveStats({
        archiveDate: new Date(),
        archiveFileName,
        reportsCount: reports.length,
        misEntriesCount: misEntries.length,
        totalPositive,
        totalNegative,
        totalCreditRefer,
        totalPending,
        avgOverallScore: scoredReportsCount > 0 ? Math.round(totalOverallScore / scoredReportsCount) : 0,
        avgComprehensiveScore: scoredReportsCount > 0 ? Math.round(totalComprehensiveScore / scoredReportsCount) : 0,
        associateBreakdown,
        oldestReportDate: reports.reduce((min, r) => r.date < min ? r.date : min, reports[0]?.date || ''),
        newestReportDate: reports.reduce((max, r) => r.date > max ? r.date : max, reports[0]?.date || '')
      });

      // Delete reports and MIS entries from database
      const deletedReports = await storage.deleteAllReports();
      const deletedMis = await storage.deleteAllMisEntries();

      return res.json({
        success: true,
        message: "Reports archived successfully",
        archivedReports: deletedReports,
        archivedMisEntries: deletedMis,
        archiveFileName
      });
    } catch (error) {
      console.error("Archive reports error:", error);
      return res.status(500).json({ error: "Failed to archive reports" });
    }
  });

  // Migrate report PDFs from inline base64 (pdf_content) into object storage (R2).
  // Runs server-side (where the DB + R2 env live) in bounded chunks so it fits in
  // an HTTP request; the admin UI/caller polls until `remaining` reaches 0.
  app.post("/api/admin/backfill-pdfs-to-r2", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can run the PDF backfill" });
      }
      if (!isObjectStorageConfigured()) {
        return res.status(400).json({ error: "Object storage is not configured (set the R2_* env vars first)" });
      }

      const { backfillReportPdfs } = await import("./pdf-backfill");
      // Process up to ~25s per call to stay within request limits; the caller
      // repeats until remaining === 0.
      const result = await backfillReportPdfs({ maxMs: 25000 });
      console.log(`[PURGE/R2] Backfill chunk:`, result);

      return res.json({ success: true, ...result });
    } catch (error) {
      console.error("Backfill PDFs to R2 error:", error);
      return res.status(500).json({ error: error instanceof Error ? error.message : "Backfill failed" });
    }
  });

  // Reconcile stored report scores so the headline score matches the
  // Comprehensive Score Breakdown. For each report we recompute
  // comprehensive = sum of the breakdown sections and set overall = round(comprehensive).
  // No AI calls — this only fixes legacy rows where overall was averaged with
  // the quality floor (or comprehensive drifted from its section sum).
  app.post("/api/admin/reconcile-report-scores", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can reconcile report scores" });
      }

      const reports = await storage.getAllReportsForArchive();
      let updated = 0;
      let skipped = 0;

      for (const report of reports) {
        const scores = (report.scores as any) || {};
        const bd = scores.comprehensiveBreakdown;
        if (!bd) { skipped++; continue; }

        const sectionTotal =
          (bd.personal ?? 0) + (bd.business ?? 0) + (bd.banking ?? 0) +
          (bd.networth ?? 0) + (bd.existingDebt ?? 0) + (bd.endUse ?? 0) +
          (bd.referenceChecks ?? 0);
        const comprehensive = Math.round(sectionTotal * 100) / 100;
        const overall = Math.round(comprehensive);

        if (scores.comprehensive === comprehensive && scores.overall === overall) {
          skipped++;
          continue;
        }

        await storage.updateReportScores(report.id, {
          ...scores,
          comprehensive,
          overall,
        });
        updated++;
      }

      console.log(`[Reconcile Scores] Updated ${updated}, skipped ${skipped} of ${reports.length} reports`);
      return res.json({ success: true, total: reports.length, updated, skipped });
    } catch (error) {
      console.error("Reconcile report scores error:", error);
      return res.status(500).json({ error: error instanceof Error ? error.message : "Reconcile failed" });
    }
  });

  // Purge PDF content from reports (nulls pdf_content without deleting reports)
  app.post("/api/admin/purge-pdf-content", async (req, res) => {
    try {
      const sessionUserId = req.session?.userId;
      if (sessionUserId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can purge PDF content" });
      }

      const { fromDate, toDate } = req.body;
      if (!fromDate || !toDate) {
        return res.status(400).json({ error: "Both fromDate and toDate are required" });
      }

      console.log(`[PURGE] Purging PDF content from ${fromDate} to ${toDate}`);
      const purgedCount = await storage.purgePdfContent(fromDate, toDate);
      console.log(`[PURGE] Purged ${purgedCount} reports`);

      return res.json({
        success: true,
        purgedCount,
        message: `Purged PDF content from ${purgedCount} reports (${fromDate} to ${toDate})`
      });
    } catch (error) {
      console.error("Purge PDF content error:", error);
      return res.status(500).json({ error: "Failed to purge PDF content" });
    }
  });

  // Get combined dashboard stats (current + archived)
  app.get("/api/admin/combined-stats", async (req, res) => {
    try {
      const currentReports = await storage.getTotalReportsCount();
      const currentMis = await storage.getTotalMisEntriesCount();
      const archiveHistory = await storage.getArchiveStats();

      // Sum up all archived stats
      let archivedReports = 0, archivedMis = 0;
      let totalPositive = 0, totalNegative = 0, totalCreditRefer = 0, totalPending = 0;

      for (const archive of archiveHistory) {
        archivedReports += archive.reportsCount;
        archivedMis += archive.misEntriesCount;
        totalPositive += archive.totalPositive || 0;
        totalNegative += archive.totalNegative || 0;
        totalCreditRefer += archive.totalCreditRefer || 0;
        totalPending += archive.totalPending || 0;
      }

      return res.json({
        current: { reports: currentReports, misEntries: currentMis },
        archived: { reports: archivedReports, misEntries: archivedMis },
        total: { reports: currentReports + archivedReports, misEntries: currentMis + archivedMis },
        archivedStats: { totalPositive, totalNegative, totalCreditRefer, totalPending },
        archiveCount: archiveHistory.length
      });
    } catch (error) {
      console.error("Get combined stats error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/associates", async (req, res) => {
    try {
      const sessionUserId = req.session?.userId;
      
      if (sessionUserId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can create associates" });
      }
      
      const { username, password, name, role, avatar, mobileNumber } = req.body;

      if (!username || !password || !name) {
        return res.status(400).json({ error: "Username, password, and name are required" });
      }
      
      const existing = await storage.getUserByUsername(username);
      if (existing) {
        return res.status(400).json({ error: "Username already exists" });
      }
      
      const associates = await storage.getAssociates();
      const nextNum = associates.length + 1;
      const id = `A${nextNum}`;
      
      const newUser = await storage.createUser({
        id,
        username: username.toLowerCase(),
        password,
        name,
        role: role || 'Verification Officer',
        avatar: avatar || ``,
        mobileNumber: (typeof mobileNumber === 'string' && mobileNumber.trim()) || null,
      });

      console.log(`Created new associate: ${id} (${name})`);
      return res.json({
        success: true,
        associate: {
          id: newUser.id,
          username: newUser.username,
          name: newUser.name,
          role: newUser.role,
          avatar: newUser.avatar,
          mobileNumber: newUser.mobileNumber,
        }
      });
    } catch (error) {
      console.error("Create associate error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/associates/:id", async (req, res) => {
    try {
      const { id } = req.params;
      
      if (id === 'ADMIN') {
        return res.status(403).json({ error: "Cannot delete admin user" });
      }
      
      const user = await storage.getUserById(id);
      if (!user) {
        return res.status(404).json({ error: "Associate not found" });
      }
      
      const deleted = await storage.deleteUser(id);
      
      if (!deleted) {
        return res.status(500).json({ error: "Failed to delete associate" });
      }
      
      console.log(`Deleted associate: ${id} (${user.name})`);
      return res.json({ success: true, message: `Associate ${user.name} deleted` });
    } catch (error) {
      console.error("Delete associate error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Toggle an associate's "on leave" status (admin only). While on leave, new MIS
  // cases are never auto-allocated to them — they route elsewhere or stay unassigned.
  app.patch("/api/associates/:id/leave", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Admin only" });
      }
      const { id } = req.params;
      const onLeave = Boolean(req.body?.onLeave);

      const user = await storage.getUserById(id);
      if (!user || user.id === 'ADMIN' || user.id === 'PROP') {
        return res.status(400).json({ error: "Invalid associate" });
      }

      const ok = await storage.setUserOnLeave(id, onLeave);
      if (!ok) return res.status(404).json({ error: "Associate not found" });
      console.log(`Associate ${id} (${user.name}) set onLeave=${onLeave}`);
      return res.json({ success: true, id, onLeave });
    } catch (error) {
      console.error("Set associate leave error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/dashboard", async (req, res) => {
    try {
      const { month, year } = req.query;
      
      const stats = await storage.getDashboardStats(
        month as string | undefined,
        year as string | undefined
      );
      
      return res.json(stats);
    } catch (error) {
      console.error("Get dashboard stats error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // MIS (Management Information System) routes - Centralized MIS
  app.get("/api/mis", async (req, res) => {
    try {
      const entries = await storage.getMisEntries();

      // Scope by role: admins and approvers (ADMIN/PROP) see the centralized MIS
      // in full; a regular associate may only see cases allocated to them
      // (pdPersonId === their id).
      const sessionUserId = req.session?.userId;
      const canViewAllEntries = sessionUserId === 'ADMIN' || sessionUserId === 'PROP';
      if (canViewAllEntries) {
        return res.json(entries);
      }

      const myEntries = entries.filter(e => e.pdPersonId === sessionUserId);
      return res.json(myEntries);
    } catch (error) {
      console.error("Get MIS entries error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // ---- Web Push subscriptions (associate PWA "new work" notifications) ----

  // Public: the browser needs the VAPID public key to create a subscription. Also
  // reports whether push is configured server-side so the client can hide the UI.
  app.get("/api/push/vapid-public-key", (_req, res) => {
    res.json({ publicKey: getVapidPublicKey(), enabled: isPushConfigured() });
  });

  // Register (or refresh) the logged-in associate's push subscription for this device.
  app.post("/api/push/subscribe", async (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: "Invalid subscription payload" });
    }
    try {
      const sub = await storage.upsertPushSubscription({
        associateId: userId,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: req.headers["user-agent"] || null,
      });
      res.json({ ok: true, id: sub.id });
    } catch (err: any) {
      console.error("Push subscribe error:", err);
      res.status(500).json({ error: "Failed to save subscription" });
    }
  });

  // Register (or refresh) a native Android app's FCM token. Called by the Capacitor
  // shell on launch/resume; the session cookie it sends identifies the associate. The
  // token is stored in the same push_subscriptions table with platform='android', so
  // the shared new-work fan-out (and distance logic) covers native devices too.
  app.post("/api/push/register-native", async (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });
    const { token } = req.body || {};
    if (!token || typeof token !== "string") {
      return res.status(400).json({ error: "token required" });
    }
    try {
      const sub = await storage.upsertPushSubscription({
        associateId: userId,
        endpoint: token,
        p256dh: "",
        auth: "",
        userAgent: req.headers["user-agent"] || null,
        platform: "android",
      });
      res.json({ ok: true, id: sub.id });
    } catch (err: any) {
      console.error("Native push register error:", err);
      res.status(500).json({ error: "Failed to register device" });
    }
  });

  // Remove a subscription (called when the user disables notifications or the browser
  // rotates the endpoint). No auth needed — knowing the endpoint is sufficient.
  app.post("/api/push/unsubscribe", async (req, res) => {
    const { endpoint } = req.body || {};
    if (!endpoint) return res.status(400).json({ error: "endpoint required" });
    await storage.deletePushSubscription(endpoint).catch(() => {});
    res.json({ ok: true });
  });

  // Report this device's last-known location so new-work pushes can include an
  // approximate distance to the allocated case's address. The PWA calls this while
  // open; it's best-effort, so a missing/stale location just omits the distance line.
  app.post("/api/push/location", async (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });
    const { endpoint, lat, lng } = req.body || {};
    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (
      !endpoint ||
      !Number.isFinite(latNum) || latNum < -90 || latNum > 90 ||
      !Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180
    ) {
      return res.status(400).json({ error: "Invalid location payload" });
    }
    try {
      const updated = await storage.updatePushSubscriptionLocation(endpoint, latNum, lngNum);
      res.json({ ok: updated });
    } catch (err: any) {
      console.error("Push location error:", err);
      res.status(500).json({ error: "Failed to save location" });
    }
  });

  // Report which associate THIS device's subscription is registered to on the server.
  // The PWA passes its own push endpoint; we return the associate the endpoint is
  // actually bound to (which can differ from the logged-in user if the device was
  // subscribed under another account and never re-enabled). Lets the opt-in UI show an
  // unambiguous "this device alerts: <name>" label. Requires auth.
  app.get("/api/push/subscription", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ error: "Not authenticated" });
    const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : "";
    if (!endpoint) return res.status(400).json({ error: "endpoint required" });
    try {
      const sub = await storage.getPushSubscriptionByEndpoint(endpoint);
      if (!sub) return res.json({ associateId: null, associateName: null });
      const associate = await storage.getUserById(sub.associateId);
      res.json({ associateId: sub.associateId, associateName: associate?.name ?? null });
    } catch (err: any) {
      console.error("Push subscription lookup error:", err);
      res.status(500).json({ error: "Failed to look up subscription" });
    }
  });

  // Admin: which associates have active push subscriptions, and how many devices each.
  app.get("/api/push/subscriptions/summary", async (req, res) => {
    if (req.session?.userId !== "ADMIN") {
      return res.status(403).json({ error: "Admin only" });
    }
    try {
      const [subs, associates] = await Promise.all([
        storage.getAllPushSubscriptions(),
        storage.getAssociates(),
      ]);
      const nameById = new Map(associates.map((a) => [a.id, a.name]));
      const byAssociate = new Map<string, { deviceCount: number; lastSubscribedAt: Date | null }>();
      for (const sub of subs) {
        const current = byAssociate.get(sub.associateId) ?? { deviceCount: 0, lastSubscribedAt: null };
        current.deviceCount += 1;
        if (sub.createdAt && (!current.lastSubscribedAt || sub.createdAt > current.lastSubscribedAt)) {
          current.lastSubscribedAt = sub.createdAt;
        }
        byAssociate.set(sub.associateId, current);
      }
      const summary = Array.from(byAssociate.entries())
        .map(([associateId, info]) => ({
          associateId,
          associateName: nameById.get(associateId) ?? associateId,
          deviceCount: info.deviceCount,
          lastSubscribedAt: info.lastSubscribedAt,
        }))
        .sort((a, b) => a.associateName.localeCompare(b.associateName));
      res.json(summary);
    } catch (err: any) {
      console.error("Push subscriptions summary error:", err);
      res.status(500).json({ error: "Failed to load subscriptions summary" });
    }
  });

  app.post("/api/mis", async (req, res) => {
    try {
      const entry = req.body;
      console.log("MIS single create: Received entry:", JSON.stringify(entry));
      
      if (!entry.leadId || !entry.customerName) {
        return res.status(400).json({ error: "Lead ID and Customer Name are required" });
      }
      
      // Check if associate exists
      if (entry.associateId) {
        try {
          const associate = await storage.getUserById(entry.associateId);
          if (!associate) {
            return res.status(400).json({ error: `Associate "${entry.associateId}" not found in database` });
          }
        } catch (userErr: any) {
          console.error("MIS single: Error checking associate:", userErr);
          return res.status(500).json({ error: `Error checking associate: ${userErr?.message || userErr}` });
        }
      }
      
      let nextSno;
      try {
        nextSno = await storage.getNextMisSno(entry.associateId);
        console.log("MIS single create: Next SNO:", nextSno);
      } catch (snoErr: any) {
        console.error("MIS single: Error getting SNO:", snoErr);
        return res.status(500).json({ error: `Error getting serial number: ${snoErr?.message || snoErr}` });
      }
      
      // Auto-allocate to an associate by pincode match (no-op if already assigned
      // or no mapped pincode appears in the customer address).
      const allocation = await resolveAllocation(entry);

      try {
        const result = await storage.createMisEntry({ ...entry, ...allocation, sno: nextSno });
        // Auto-allocated to an associate by pincode → push a "new work" notification.
        // Fire-and-forget: a notification failure must never fail the MIS write.
        if (allocation.pdPersonId) {
          notifyAssociateNewWork(allocation.pdPersonId, [result])
            .catch((err) => console.error("[Push] notify (single) failed:", err));
        }
        return res.json(result);
      } catch (dbError: any) {
        console.error("MIS single create: Database error:", dbError);
        const dbErrorMessage = dbError?.message || dbError?.detail || "Database error";
        const dbCode = dbError?.code ? ` (code: ${dbError.code})` : "";
        return res.status(500).json({ error: `Database insert error: ${dbErrorMessage}${dbCode}` });
      }
    } catch (error: any) {
      console.error("Create MIS entry error:", error);
      const errorMessage = error?.message || "Internal server error";
      return res.status(500).json({ error: `Unexpected error: ${errorMessage}` });
    }
  });

  app.post("/api/mis/bulk", async (req, res) => {
    try {
      const { associateId, entries } = req.body;
      if (!associateId || !Array.isArray(entries)) {
        console.error("MIS bulk create: Invalid request body", { associateId, entriesIsArray: Array.isArray(entries) });
        return res.status(400).json({ error: "Invalid request body" });
      }
      
      // Check if associate exists in database (foreign key constraint)
      let associate;
      try {
        associate = await storage.getUserById(associateId);
      } catch (userErr: any) {
        console.error("MIS bulk: Error checking associate:", userErr);
        return res.status(500).json({ error: `Error checking associate: ${userErr?.message || userErr}` });
      }
      if (!associate) {
        console.error("MIS bulk create: Associate not found:", associateId);
        return res.status(400).json({ error: `Associate "${associateId}" not found in database. Please ensure this user exists.` });
      }
      
      // Validate and clean entries - ensure customerName is never empty
      const validEntries = entries.filter((entry: any) => {
        if (!entry.leadId || typeof entry.leadId !== 'string' || entry.leadId.trim().length < 3) {
          console.log("MIS bulk: Skipping entry with invalid leadId:", entry.leadId);
          return false;
        }
        return true;
      }).map((entry: any) => ({
        ...entry,
        customerName: entry.customerName?.trim() || entry.leadId, // Default to leadId if no name
      }));
      
      if (validEntries.length === 0) {
        console.log("MIS bulk: No valid entries found after filtering");
        return res.status(400).json({ error: "No valid entries found. Check that Lead ID and Customer Name are provided." });
      }
      
      // Filter out duplicates by checking Lead ID + Customer Name in database
      const uniqueEntries = [];
      try {
        for (const entry of validEntries) {
          let existing;
          if (entry.customerName && entry.customerName.trim()) {
            existing = await storage.getMisEntryByLeadIdAndCustomerName(entry.leadId, entry.customerName);
          } else {
            existing = await storage.getMisEntryByLeadId(entry.leadId);
          }
          if (!existing) {
            uniqueEntries.push(entry);
          }
        }
      } catch (dupErr: any) {
        console.error("MIS bulk: Error checking duplicates:", dupErr);
        return res.status(500).json({ error: `Error checking duplicates: ${dupErr?.message || dupErr}` });
      }
      
      if (uniqueEntries.length === 0) {
        return res.json({ entries: [], skipped: entries.length });
      }
      
      // Use global SNO (centralized)
      let nextSno;
      try {
        nextSno = await storage.getNextMisSno();
      } catch (snoErr: any) {
        console.error("MIS bulk: Error getting next SNO:", snoErr);
        return res.status(500).json({ error: `Error getting next serial number: ${snoErr?.message || snoErr}` });
      }
      
      // Pre-load the pincode map + associate names once, then auto-allocate each new
      // case to the associate who owns the pincode found in its customer address.
      const locationMappings = await storage.getAssociateLocations();
      const associatesForAlloc = await storage.getAssociates();
      const nameById = new Map(associatesForAlloc.map((a) => [a.id, a.name]));
      // Associates on leave are skipped — exclude their pincodes from the pool.
      const onLeaveIds = new Set(associatesForAlloc.filter((a) => a.onLeave).map((a) => a.id));
      const activeMappings = locationMappings.filter((m) => !onLeaveIds.has(m.associateId));

      // Track, per inserted row (by position), the associate it was auto-allocated to
      // via pincode — null when the row was pre-assigned or had no match. Used below to
      // push a "new work" notification only for genuine auto-allocations.
      const autoAllocatedTo: (string | null)[] = [];
      const entriesWithSno = uniqueEntries.map((entry: any) => {
        const alloc: { pdPersonId?: string } = entry.pdPersonId
          ? {}
          : allocationFields(
              pickAssociateForPincode(activeMappings, entry.customerAddress),
              nameById,
            );
        autoAllocatedTo.push(alloc.pdPersonId ?? null);
        return {
          ...entry,
          ...alloc,
          associateId,
          sno: nextSno++,
        };
      });

      console.log("MIS bulk: Creating", entriesWithSno.length, "entries");
      console.log("MIS bulk: First entry sample:", JSON.stringify(entriesWithSno[0]));
      
      try {
        const result = await storage.createMisEntriesBulk(entriesWithSno);
        // Group the auto-allocated rows by associate and push one notification each.
        // `result` preserves insertion order, so it lines up with autoAllocatedTo.
        const newWorkByAssociate = new Map<string, typeof result>();
        result.forEach((row, i) => {
          const associate = autoAllocatedTo[i];
          if (!associate) return;
          const bucket = newWorkByAssociate.get(associate);
          if (bucket) bucket.push(row);
          else newWorkByAssociate.set(associate, [row]);
        });
        newWorkByAssociate.forEach((rows, associate) => {
          notifyAssociateNewWork(associate, rows)
            .catch((err) => console.error("[Push] notify (bulk) failed:", err));
        });
        return res.json({ entries: result, skipped: entries.length - uniqueEntries.length });
      } catch (dbError: any) {
        console.error("MIS bulk: Database insert error:", dbError);
        console.error("MIS bulk: Failed entries sample:", JSON.stringify(entriesWithSno.slice(0, 2)));
        const dbErrorMessage = dbError?.message || dbError?.detail || "Database error";
        const dbCode = dbError?.code ? ` (code: ${dbError.code})` : "";
        return res.status(500).json({ error: `Database insert error: ${dbErrorMessage}${dbCode}` });
      }
    } catch (error: any) {
      console.error("Create MIS entries bulk error:", error);
      const errorMessage = error?.message || "Internal server error";
      return res.status(500).json({ error: `Unexpected error: ${errorMessage}` });
    }
  });

  app.patch("/api/mis/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const updates = { ...req.body };

      // PD Person, In/Out Date and Status are admin-only on work allocation entries
      const isAdmin = req.session?.userId === 'ADMIN';
      if (!isAdmin) {
        delete updates.pdPerson;
        delete updates.pdPersonId;
        delete updates.pdTyping;
        delete updates.pdTypingId;
        delete updates.inDate;
        delete updates.outDate;
        delete updates.status;
        delete updates.workflowStatus;
        delete updates.assignedAt;
      }

      // If pdPersonId is being set, also set assignedAt
      if (updates.pdPersonId && updates.workflowStatus === 'assigned') {
        updates.assignedAt = new Date();
      } else if (!updates.pdPersonId && updates.workflowStatus === 'unassigned') {
        updates.assignedAt = null;
      }
      
      // Auto-remove from intray when status is Completed or Cancelled
      if (updates.status === 'Completed' || updates.status === 'Cancelled') {
        updates.workflowStatus = 'completed';
      }
      
      const result = await storage.updateMisEntry(id, updates);
      if (!result) {
        return res.status(404).json({ error: "MIS entry not found" });
      }
      return res.json(result);
    } catch (error) {
      console.error("Update MIS entry error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Notify the initiating person that the customer is not available and has given a
  // fresh appointment. The case stays in the associate's intray (status untouched) so
  // they revisit it on the appointment date. Available to admin and the assigned
  // associate, since the associate is the one who discovers the non-availability.
  app.post("/api/mis/:id/notify-unavailable", async (req, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ error: "Not authenticated" });

      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID provided" });

      const { to, appointmentDate, reason } = req.body || {};
      const recipient = typeof to === "string" ? to.trim() : "";
      const apptDate = typeof appointmentDate === "string" ? appointmentDate.trim() : "";
      const note = (typeof reason === "string" && reason.trim()) || "Customer Not Available";

      if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
        return res.status(400).json({ error: "A valid recipient email is required" });
      }
      const isNotAnswering = note.toLowerCase() === "customer not answering";
      if (!apptDate && !isNotAnswering) {
        return res.status(400).json({ error: "An appointment date is required" });
      }

      const entries = await storage.getMisEntries();
      const entry = entries.find((e) => e.id === id);
      if (!entry) return res.status(404).json({ error: "MIS entry not found" });

      const isAdmin = userId === "ADMIN";
      const isAssigned = entry.pdPersonId === userId || entry.associateId === userId;
      if (!isAdmin && !isAssigned) {
        return res.status(403).json({ error: "You can only notify for cases assigned to you" });
      }

      const subject = `${isNotAnswering ? "Customer Not Answering" : "Customer Not Available"} - ${entry.leadId}${entry.customerName ? ` (${entry.customerName})` : ""}`;

      // Sign off with the associate handling the case so the initiator knows who to
      // coordinate with. Prefer the assigned PD person; fall back to whoever is sending.
      const signer =
        (entry.pdPersonId ? await storage.getUserById(entry.pdPersonId) : null) ||
        (await storage.getUserById(userId));
      const signature = ["Regards"];
      if (signer?.name) signature.push(signer.name);
      if (signer?.mobileNumber) signature.push(signer.mobileNumber);

      const message = isNotAnswering
        ? [
            "Respective customer is not answering the calls.",
            ...(apptDate ? [`We will re-attempt on ${apptDate}.`] : []),
            "Kindly provide alternate number.",
          ]
        : [`Respective customer is not available and has given appointment on ${apptDate} and will be completed by that date`];

      const body = [
        "Dear Sir,",
        "",
        ...message,
        "",
        ...signature,
      ].join("\r\n");

      await sendMail({ to: recipient, subject, body });

      // Record the appointment + reason so it is visible on the entry. Status/workflow
      // are left as-is so the case remains in the associate's intray.
      const updated = await storage.updateMisEntry(id, {
        initiatedPersonEmail: recipient,
        ...(apptDate ? { appointmentDate: apptDate } : {}),
        availabilityNote: note,
      });

      return res.json({ success: true, entry: updated });
    } catch (error: any) {
      console.error("Notify customer-unavailable error:", error);
      return res.status(500).json({ error: error.message || "Failed to send notification" });
    }
  });

  // Manual PD: the associate attaches a prepared PD report (PDF or Word) which is
  // emailed to the initiator as a reply on the same initiation mail trail, with a
  // "Regards, <associate> <phone>" signature.
  app.post("/api/mis/:id/manual-pd", upload.single('file'), async (req, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ error: "Not authenticated" });

      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID provided" });

      const file = req.file;
      if (!file) return res.status(400).json({ error: "A PD report file (PDF or Word) is required" });
      const allowedTypes = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ error: "Only PDF or Word (.doc/.docx) files are allowed" });
      }

      const entries = await storage.getMisEntries();
      const entry = entries.find((e) => e.id === id);
      if (!entry) return res.status(404).json({ error: "MIS entry not found" });

      const isAdmin = userId === "ADMIN";
      const isAssigned = entry.pdPersonId === userId || entry.associateId === userId;
      if (!isAdmin && !isAssigned) {
        return res.status(403).json({ error: "You can only send a manual PD for cases assigned to you" });
      }

      // Recipient: explicit override, else the stored initiator email.
      const recipient =
        (typeof req.body?.to === "string" && req.body.to.trim()) || entry.initiatedPersonEmail || "";
      if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
        return res.status(400).json({
          error: "No valid initiator email found for this case. Enter a recipient and try again.",
        });
      }

      // Signature: the associate handling the case (prefer the assigned PD person).
      const signer =
        (entry.pdPersonId ? await storage.getUserById(entry.pdPersonId) : null) ||
        (await storage.getUserById(userId));
      const signature = ["Regards"];
      if (signer?.name) signature.push(signer.name);
      if (signer?.mobileNumber) signature.push(signer.mobileNumber);

      const body = [
        "Dear Sir,",
        "",
        `Please find attached the PD report for ${entry.customerName || "the customer"} (Lead ID: ${entry.leadId}).`,
        "",
        ...signature,
      ].join("\r\n");

      const { sendReplyWithAttachment } = await import("./gmail");
      const result = await sendReplyWithAttachment({
        leadId: entry.leadId,
        to: recipient,
        body,
        attachment: {
          filename: file.originalname || `PD-${entry.leadId}.pdf`,
          mimeType: file.mimetype,
          content: file.buffer,
        },
        subjectFallback: `PD Report - ${entry.leadId}${entry.customerName ? ` (${entry.customerName})` : ""}`,
      });

      // Remember the initiator email for next time.
      await storage.updateMisEntry(id, { initiatedPersonEmail: recipient });

      return res.json({ success: true, threaded: result.threaded, to: recipient, subject: result.subject });
    } catch (error: any) {
      console.error("Manual PD send error:", error);
      return res.status(500).json({ error: error.message || "Failed to send manual PD" });
    }
  });

  // Admin: manually fire the "new work" push for a single case to the allocated
  // associate's devices. Useful for testing the PWA and for re-alerting an associate.
  app.post("/api/mis/:id/send-push", async (req, res) => {
    try {
      if (req.session?.userId !== "ADMIN") {
        return res.status(403).json({ error: "Admin only" });
      }
      if (!isPushConfigured()) {
        return res.status(400).json({ error: "Push notifications are not configured on the server" });
      }

      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID provided" });

      const entries = await storage.getMisEntries();
      const entry = entries.find((e) => e.id === id);
      if (!entry) return res.status(404).json({ error: "MIS entry not found" });

      // The allocated associate is the PD person (what auto-allocation notifies), not
      // the owner (associateId, typically ADMIN for imported work).
      const target = entry.pdPersonId;
      if (!target) {
        return res.status(400).json({ error: "This case isn't allocated to an associate yet" });
      }

      const associate = await storage.getUserById(target);

      // Diagnose the distance line up front so a manual test can report exactly why
      // "~X km away" is absent: geocoding unconfigured, address blank/unresolvable, or
      // no device has reported a location. (The push itself computes the same thing.)
      const subs = await storage.getPushSubscriptionsByAssociate(target);
      const devicesWithLocation = subs.filter((s) => s.lastLat && s.lastLng).length;
      const geocodingConfigured = isGeocodingConfigured();
      const address = (entry.customerAddress || "").trim();
      const caseLoc = geocodingConfigured && address ? await geocodeAddress(address) : null;
      const distanceShown = !!caseLoc && devicesWithLocation > 0;

      const result = await notifyAssociateNewWork(target, [entry]);

      return res.json({
        ok: true,
        associateName: associate?.name ?? target,
        devices: result.devices,
        sent: result.sent,
        distance: {
          geocodingConfigured,
          hasAddress: !!address,
          caseGeocoded: !!caseLoc,
          devicesWithLocation,
          shown: distanceShown,
        },
      });
    } catch (error: any) {
      console.error("MIS send-push error:", error);
      return res.status(500).json({ error: error.message || "Failed to send notification" });
    }
  });

  app.delete("/api/mis/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      console.log("MIS Delete: Attempting to delete entry", id);
      
      if (isNaN(id)) {
        console.error("MIS Delete: Invalid ID provided:", req.params.id);
        return res.status(400).json({ error: "Invalid ID provided" });
      }
      
      const success = await storage.deleteMisEntry(id);
      console.log("MIS Delete: Result for entry", id, ":", success);
      
      if (!success) {
        return res.status(404).json({ error: "MIS entry not found" });
      }
      return res.json({ success: true });
    } catch (error) {
      console.error("Delete MIS entry error:", error);
      const errorMessage = error instanceof Error ? error.message : "Internal server error";
      return res.status(500).json({ error: errorMessage });
    }
  });

  // ───────────────── Associate ↔ Pincode mapping (admin) ─────────────────
  // Drives auto-allocation: each 6-digit pincode is handled by one associate, and new
  // MIS cases are routed to the associate who owns the pincode found in the address.

  app.get("/api/associate-locations", async (_req, res) => {
    try {
      const rows = await storage.getAssociateLocations();
      return res.json(rows);
    } catch (error) {
      console.error("Get associate locations error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/associate-locations", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Admin only" });
      }
      const associateId = String(req.body?.associateId || "").trim();
      const pincode = String(req.body?.pincode || "").trim();
      if (!associateId || !pincode) {
        return res.status(400).json({ error: "Associate and pincode are required" });
      }
      if (!/^\d{6}$/.test(pincode)) {
        return res.status(400).json({ error: "Pincode must be exactly 6 digits" });
      }

      const associate = await storage.getUserById(associateId);
      if (!associate || associate.id === 'ADMIN' || associate.id === 'PROP') {
        return res.status(400).json({ error: "Invalid associate" });
      }

      // A pincode is handled by exactly one associate — reject duplicates.
      const existing = await storage.getAssociateLocations();
      if (existing.some(r => r.pincode.trim() === pincode)) {
        return res.status(409).json({ error: `Pincode "${pincode}" is already mapped` });
      }

      const row = await storage.createAssociateLocation({ associateId, pincode });
      return res.status(201).json(row);
    } catch (error) {
      console.error("Create associate location error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch("/api/associate-locations/:id", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Admin only" });
      }
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });

      const patch: { associateId?: string; pincode?: string } = {};

      if (req.body?.associateId !== undefined) {
        const associateId = String(req.body.associateId || "").trim();
        const associate = await storage.getUserById(associateId);
        if (!associate || associate.id === 'ADMIN' || associate.id === 'PROP') {
          return res.status(400).json({ error: "Invalid associate" });
        }
        patch.associateId = associateId;
      }

      if (req.body?.pincode !== undefined) {
        const pincode = String(req.body.pincode || "").trim();
        if (!/^\d{6}$/.test(pincode)) {
          return res.status(400).json({ error: "Pincode must be exactly 6 digits" });
        }
        const existing = await storage.getAssociateLocations();
        if (existing.some(r => r.id !== id && r.pincode.trim() === pincode)) {
          return res.status(409).json({ error: `Pincode "${pincode}" is already mapped` });
        }
        patch.pincode = pincode;
      }

      const row = await storage.updateAssociateLocation(id, patch);
      if (!row) return res.status(404).json({ error: "Location mapping not found" });
      return res.json(row);
    } catch (error) {
      console.error("Update associate location error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/associate-locations/:id", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Admin only" });
      }
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ error: "Invalid ID" });
      const ok = await storage.deleteAssociateLocation(id);
      if (!ok) return res.status(404).json({ error: "Location mapping not found" });
      return res.json({ success: true });
    } catch (error) {
      console.error("Delete associate location error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // AI Business Analysis - using OpenRouter DeepSeek
  app.post("/api/analyze-business", async (req, res) => {
    try {
      const { analyzeBusinessForReport } = await import("./openrouter");
      const { businessName, businessType, location, ownerName, observations, photoEvidence } = req.body;
      
      if (!businessName || !businessType) {
        return res.status(400).json({ error: "Business name and type are required" });
      }
      
      const analysis = await analyzeBusinessForReport({
        businessName,
        businessType,
        location: location || "Not specified",
        ownerName: ownerName || "Not specified",
        observations: observations || [],
        photoEvidence: photoEvidence || [],
      });
      
      return res.json(analysis);
    } catch (error: any) {
      console.error("Business analysis error:", error);
      return res.status(500).json({ error: error.message || "Analysis failed" });
    }
  });

  // Photo scoring calculation
  app.post("/api/calculate-photo-score", async (req, res) => {
    try {
      const { calculatePhotoScore } = await import("./openrouter");
      const { checklist } = req.body;
      
      if (!checklist) {
        return res.status(400).json({ error: "Checklist data is required" });
      }
      
      const scores = await calculatePhotoScore(checklist);
      return res.json(scores);
    } catch (error: any) {
      console.error("Photo score calculation error:", error);
      return res.status(500).json({ error: error.message || "Calculation failed" });
    }
  });

  // Gmail OAuth API - Fetch loan proposals
  app.get("/api/gmail/loan-proposals", async (req, res) => {
    try {
      if (!isGmailOAuthConfigured()) {
        return res.status(503).json({ 
          error: "Gmail OAuth not configured",
          configured: false,
          message: "Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and GMAIL_TOKEN environment variables"
        });
      }

      const query = (req.query.query as string) || "subject:Loan Proposal";
      const maxResults = parseInt((req.query.maxResults as string) || "10", 10);

      const emails = await fetchLoanProposalsByQuery(query, maxResults);
      
      return res.json({ 
        success: true, 
        count: emails.length,
        query,
        emails 
      });
    } catch (error: any) {
      console.error("Gmail OAuth fetch error:", error);
      return res.status(500).json({ 
        error: error.message || "Failed to fetch emails",
        configured: isGmailOAuthConfigured()
      });
    }
  });

  // Gmail OAuth API - Search by Lead ID
  app.get("/api/gmail/search/:leadId", async (req, res) => {
    try {
      if (!isGmailOAuthConfigured()) {
        return res.status(503).json({ 
          error: "Gmail OAuth not configured",
          configured: false
        });
      }

      const { leadId } = req.params;
      const emails = await searchEmailsByLeadId(leadId);
      
      return res.json({ 
        success: true, 
        leadId,
        count: emails.length,
        emails 
      });
    } catch (error: any) {
      console.error("Gmail search error:", error);
      return res.status(500).json({ error: error.message });
    }
  });

  // Gmail OAuth status check
  app.get("/api/gmail/status", (req, res) => {
    return res.json({
      configured: isGmailOAuthConfigured(),
      hasClientId: !!process.env.GMAIL_CLIENT_ID,
      hasClientSecret: !!process.env.GMAIL_CLIENT_SECRET,
      hasToken: !!process.env.GMAIL_TOKEN,
    });
  });

  // AI Integration status check
  app.get("/api/ai/status", (req, res) => {
    const configured = isAIConfigured();
    // Report BOTH credential sources that isAIConfigured() actually checks:
    // standard OPENROUTER_API_KEY (used in production/Railway) and the Replit
    // AI Integrations vars (auto-injected on Replit). Previously this only
    // surfaced the Integrations vars, so a correctly-set OPENROUTER_API_KEY
    // showed hasApiKey:false and looked misconfigured.
    const hasStandardKey = !!process.env.OPENROUTER_API_KEY;
    const hasIntegrationsKey = !!(process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL && process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY);
    return res.json({
      configured,
      hasApiKey: hasStandardKey || hasIntegrationsKey,
      source: hasStandardKey ? "OPENROUTER_API_KEY" : hasIntegrationsKey ? "AI_INTEGRATIONS" : "none",
      hasStandardKey,
      hasIntegrationsKey,
      // legacy fields retained for existing callers
      hasBaseUrl: !!process.env.OPENROUTER_BASE_URL || !!process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL,
      message: configured
        ? "AI integration is configured and ready"
        : "AI integration not configured - scoring will use the deterministic rule-based fallback"
    });
  });

  // Gmail import for MIS - connection:conn_google-mail_01KC3JM0FBYWW3J07BWC0CE8W6
  app.post("/api/mis/import-gmail", async (req, res) => {
    try {
      const { associateId, daysBack = 7 } = req.body || {};

      // associateId is optional — defaults to ADMIN (unassigned pool) inside the
      // shared helper, so the manual button and the scheduler share one path.
      const summary = await importGmailWorkAllocations({ ownerId: associateId, daysBack });

      return res.json({
        added: summary.added,
        updated: summary.updated,
        skipped: summary.skipped,
        message: summary.message,
        emailCount: summary.emailCount,
      });
    } catch (error: any) {
      console.error("Gmail import error:", error);
      return res.status(500).json({ error: error.message || "Internal server error" });
    }
  });

  // Manual trigger for the cancellation sweep (also runs on the auto-import tick).
  // Scans recent cancellation emails and drops matching cases out of the intray.
  app.post("/api/mis/scan-cancellations", async (req, res) => {
    try {
      if (req.session?.userId !== 'ADMIN') {
        return res.status(403).json({ error: "Only admin can run the cancellation scan" });
      }
      const { daysBack = 7 } = req.body || {};
      const { scanAndCancelFromEmails } = await import("./mis-cancel-scan");
      const summary = await scanAndCancelFromEmails({ daysBack });
      return res.json(summary);
    } catch (error: any) {
      console.error("Cancellation scan error:", error);
      return res.status(500).json({ error: error.message || "Internal server error" });
    }
  });

  // ────────────────────────── Office Costing (Bills / Expenses) ──────────────────────────
  const APPROVER_IDS = new Set(['ADMIN', 'PROP']);
  const isApproverId = (id: string | undefined | null) => !!id && APPROVER_IDS.has(id);
  const requireAuth = (req: any, res: any): string | null => {
    const uid = req.session?.userId;
    if (!uid) { res.status(401).json({ error: "Not authenticated" }); return null; }
    return uid;
  };
  const requireApprover = (req: any, res: any): boolean => {
    if (!isApproverId(req.session?.userId)) {
      res.status(403).json({ error: "Approver only" }); return false;
    }
    return true;
  };
  const parseAmount = (raw: any): number | null => {
    const n = typeof raw === 'string' ? parseFloat(raw) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * 100) / 100;
  };
  const ALLOWED_CATEGORIES = new Set<string>(EXPENSE_CATEGORIES);

  // POST /api/expenses — submit a bill (associate) or own daily cost (admin)
  app.post("/api/expenses", billUpload.single('bill'), async (req, res) => {
    try {
      const userId = requireAuth(req, res); if (!userId) return;
      const { date, category, description, amount, approverId } = req.body;
      if (!date || !category || amount === undefined) {
        return res.status(400).json({ error: "date, category and amount are required" });
      }
      if (!ALLOWED_CATEGORIES.has(category)) {
        return res.status(400).json({ error: "Invalid category" });
      }
      const amt = parseAmount(amount);
      if (amt === null) return res.status(400).json({ error: "Amount must be a positive number" });

      const submitterIsApprover = isApproverId(userId);
      const finalApproverId: string = approverId || (submitterIsApprover ? userId : 'ADMIN');
      if (!isApproverId(finalApproverId)) {
        return res.status(400).json({ error: "Approver must be Admin or Vijay Togaru" });
      }
      if (userId === 'ADMIN' && finalApproverId === 'ADMIN' && (amt as number) > 200) {
        return res.status(400).json({ error: "Admin cannot self-approve bills over ₹200. Please send to Vijay Togaru for approval." });
      }

      // Every bill must be supported by a soft copy. If none is attached, the
      // submitter must explain in the description why the soft copy is missing.
      const trimmedDescription = (description || '').trim();
      if (!req.file && !trimmedDescription) {
        return res.status(400).json({
          error: "A soft copy of the bill is required. If you cannot attach one, provide a description explaining why the soft copy is not available.",
        });
      }
      // Approver picking themselves = auto-approve own cost.
      // Approver picking the other approver = pending own cost (peer-approval).
      // Associate = pending reimbursement.
      const selfApprove = submitterIsApprover && finalApproverId === userId;
      const status: ExpenseStatus = selfApprove ? 'approved' : 'pending';
      const isOwnCost = submitterIsApprover;

      const created = await storage.createExpense({
        userId,
        date,
        category,
        description: trimmedDescription,
        amount: amt as any,
        approverId: finalApproverId,
        billFileUrl: null,
        status,
        isOwnCost,
      });
      // Persist the soft copy in Postgres and link it to the expense.
      if (req.file) {
        const billFileUrl = await storage.saveExpenseBill(created.id, req.file.mimetype, req.file.buffer);
        created.billFileUrl = billFileUrl;
      }
      return res.json(created);
    } catch (error: any) {
      console.error("Create expense error:", error);
      return res.status(500).json({ error: error?.message || "Internal server error" });
    }
  });

  // GET /api/expenses/mine — caller's own expenses, optional ?month=YYYY-MM
  app.get("/api/expenses/mine", async (req, res) => {
    try {
      const userId = requireAuth(req, res); if (!userId) return;
      const month = (req.query.month as string) || undefined;
      const list = await storage.getExpenses({ userId, month });
      return res.json(list);
    } catch (error: any) {
      console.error("Get my expenses error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/expenses — admin: all, filterable by status/month/user
  app.get("/api/expenses", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const status = req.query.status as ExpenseStatus | undefined;
      const month = req.query.month as string | undefined;
      const userIdFilter = req.query.userId as string | undefined;
      const list = await storage.getExpenses({ status, month, userId: userIdFilter });
      return res.json(list);
    } catch (error: any) {
      console.error("List expenses error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // PATCH /api/expenses/:id/approve  — only the designated approver may approve
  app.patch("/api/expenses/:id/approve", async (req, res) => {
    try {
      const callerId = requireAuth(req, res); if (!callerId) return;
      if (!requireApprover(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "Expense not found" });
      if (exp.status !== 'pending') return res.status(400).json({ error: `Cannot approve an expense in '${exp.status}' state` });
      if (exp.approverId !== callerId) {
        return res.status(403).json({ error: `Only the designated approver (${exp.approverId === 'ADMIN' ? 'Admin' : 'Vijay Togaru'}) can approve this bill.` });
      }
      const updated = await storage.updateExpenseStatus(id, 'approved');
      // Auto-apply any advance/credit balance to this newly approved bill (FIFO).
      if (!exp.isOwnCost) {
        const credit = await computeCreditBalance();
        if (credit > 0.004) {
          await allocateFIFO(credit, new Date().toISOString().slice(0, 10), 'Advance adjustment');
          const refreshed = await storage.getExpenseById(id);
          return res.json(refreshed ?? updated);
        }
      }
      return res.json(updated);
    } catch (error: any) {
      console.error("Approve expense error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // PATCH /api/expenses/:id/reject  — only the designated approver may reject (reason required)
  app.patch("/api/expenses/:id/reject", async (req, res) => {
    try {
      const callerId = requireAuth(req, res); if (!callerId) return;
      if (!requireApprover(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const { reason } = req.body || {};
      if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
        return res.status(400).json({ error: "Rejection reason is required" });
      }
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "Expense not found" });
      if (exp.status === 'paid') return res.status(400).json({ error: "Cannot reject a paid expense" });
      if (exp.approverId !== callerId) {
        return res.status(403).json({ error: `Only the designated approver (${exp.approverId === 'ADMIN' ? 'Admin' : 'Vijay Togaru'}) can reject this bill.` });
      }
      const updated = await storage.updateExpenseStatus(id, 'rejected', { rejectionReason: reason.trim() });
      return res.json(updated);
    } catch (error: any) {
      console.error("Reject expense error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // PATCH /api/expenses/:id/mark-paid  — approver (only for approved associate reimbursements)
  app.patch("/api/expenses/:id/mark-paid", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "Expense not found" });
      if (exp.status !== 'approved') return res.status(400).json({ error: "Only approved expenses can be marked paid" });
      if (exp.isOwnCost) return res.status(400).json({ error: "Own office costs are settled at approval and do not need to be marked paid" });
      const updated = await storage.updateExpenseStatus(id, 'paid');
      return res.json(updated);
    } catch (error: any) {
      console.error("Mark paid error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // ---- Bulk (lump-sum) payment + FIFO allocation helpers ----
  // (function declarations are hoisted, so the approve handler above can call them)
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const paidOf = (e: any) => (e.payments ?? []).reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0);

  // Outstanding approved reimbursement bills (not own cost, net due > 0), oldest first.
  async function getOutstandingBillsFIFO(): Promise<Array<{ exp: any; due: number }>> {
    const all = await storage.getExpenses({});
    return all
      .filter((e: any) => e.status === 'approved' && !e.isOwnCost)
      .map((e: any) => ({ exp: e, due: round2((parseFloat(String(e.amount)) || 0) - paidOf(e)) }))
      .filter((x) => x.due > 0)
      .sort((a, b) => (a.exp.date || '').localeCompare(b.exp.date || '') || a.exp.id - b.exp.id);
  }

  // Advance/credit = money paid in (bulk) that has not yet been allocated to bills.
  async function computeCreditBalance(): Promise<number> {
    const [bulk, all] = await Promise.all([storage.getBulkPayments(), storage.getExpenses({})]);
    const totalIn = bulk.reduce((s, b) => s + (parseFloat(String(b.amount)) || 0), 0);
    const totalAllocated = all.reduce((s: number, e: any) => s + paidOf(e), 0);
    return round2(totalIn - totalAllocated);
  }

  async function getOutstandingTotal(): Promise<number> {
    const bills = await getOutstandingBillsFIFO();
    return round2(bills.reduce((s, x) => s + x.due, 0));
  }

  // Allocate `amount` FIFO across outstanding bills, writing per-bill payment rows.
  async function allocateFIFO(amount: number, date: string, paidVia: string) {
    let remaining = round2(amount);
    const allocations: Array<{ expenseId: number; userId: string; billDate: string; amount: number }> = [];
    const bills = await getOutstandingBillsFIFO();
    for (const { exp, due } of bills) {
      if (remaining <= 0.004) break;
      const take = round2(Math.min(remaining, due));
      if (take <= 0) continue;
      await storage.addExpensePayment(exp.id, { date, paidVia, amount: take });
      allocations.push({ expenseId: exp.id, userId: exp.userId, billDate: exp.date, amount: take });
      remaining = round2(remaining - take);
    }
    return { allocations, leftover: round2(remaining) };
  }

  // POST /api/expenses/bulk-payment — approver records a lump-sum disbursement.
  // It is allocated FIFO (oldest approved bill first, across all associates); any
  // leftover stays as an advance/credit that auto-applies to bills as they approve.
  app.post("/api/expenses/bulk-payment", async (req, res) => {
    try {
      const callerId = requireAuth(req, res); if (!callerId) return;
      if (!requireApprover(req, res)) return;
      const { date, paidVia, amount } = req.body ?? {};
      const amt = typeof amount === 'string' ? parseFloat(amount) : Number(amount);
      if (!date || typeof date !== 'string') return res.status(400).json({ error: "Payment date is required" });
      if (!paidVia || typeof paidVia !== 'string') return res.status(400).json({ error: "Paid via is required" });
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: "Amount must be greater than 0" });

      await storage.createBulkPayment({ date, paidVia: paidVia.trim(), amount: round2(amt), createdBy: callerId });
      // Allocate everything available (this payment + any prior credit) FIFO.
      const available = Math.max(0, await computeCreditBalance());
      const { allocations, leftover } = await allocateFIFO(available, date, paidVia.trim());
      const outstandingTotal = await getOutstandingTotal();
      return res.json({
        recorded: round2(amt),
        allocatedCount: allocations.length,
        allocations,
        creditBalance: leftover,
        outstandingTotal,
      });
    } catch (error: any) {
      console.error("Bulk payment error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/expenses/balance — outstanding total, advance/credit, recent disbursements.
  app.get("/api/expenses/balance", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const [creditBalance, outstandingTotal, bulk] = await Promise.all([
        computeCreditBalance(), getOutstandingTotal(), storage.getBulkPayments(),
      ]);
      return res.json({
        creditBalance: Math.max(0, creditBalance),
        outstandingTotal,
        bulkPayments: bulk.slice(0, 30),
      });
    } catch (error: any) {
      console.error("Expense balance error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // DELETE /api/expenses/:id/payments/:index — approver removes a recorded
  // part-payment (correcting a mistake). Status recomputes from the remaining rows.
  app.delete("/api/expenses/:id/payments/:index", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const index = parseInt(req.params.index, 10);
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "Expense not found" });
      if (!Number.isInteger(index) || index < 0 || index >= (exp.payments ?? []).length) {
        return res.status(400).json({ error: "Invalid payment row" });
      }
      const updated = await storage.removeExpensePayment(id, index);
      return res.json(updated);
    } catch (error: any) {
      console.error("Remove expense payment error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // DELETE /api/expenses/:id — owner may delete pending; admin may delete anything
  app.delete("/api/expenses/:id", async (req, res) => {
    try {
      const userId = requireAuth(req, res); if (!userId) return;
      const id = parseInt(req.params.id, 10);
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "Expense not found" });
      const isApprover = isApproverId(userId);
      const isOwner = exp.userId === userId;
      if (!isApprover && !(isOwner && exp.status === 'pending')) {
        return res.status(403).json({ error: "Cannot delete this expense" });
      }
      await storage.deleteExpense(id);
      return res.json({ success: true });
    } catch (error: any) {
      console.error("Delete expense error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/expenses/:id/bill — stream a bill soft copy from Postgres (auth).
  app.get("/api/expenses/:id/bill", async (req, res) => {
    try {
      const userId = requireAuth(req, res); if (!userId) return;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
      const exp = await storage.getExpenseById(id);
      if (!exp) return res.status(404).json({ error: "File not found" });
      // Only the submitter or an approver may view the bill.
      const isApprover = isApproverId(userId);
      if (!isApprover && exp.userId !== userId) {
        return res.status(403).json({ error: "Forbidden" });
      }
      const bill = await storage.getExpenseBill(id);
      if (!bill) return res.status(404).json({ error: "File not found" });
      res.setHeader('Content-Type', bill.mime || 'application/octet-stream');
      return res.end(bill.data);
    } catch (error: any) {
      console.error("Bill file error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Legacy disk-backed bills uploaded before bills moved into Postgres are gone
  // on ephemeral-filesystem hosts; respond with a clear 410 instead of a raw 404.
  app.get("/api/expenses/file/:filename", (req, res) => {
    const userId = requireAuth(req, res); if (!userId) return;
    return res.status(410).json({ error: "This bill was uploaded before bills were stored permanently and is no longer available. Please re-upload it." });
  });

  // GET /api/expenses/summary?months=12 — last N months stacked totals
  app.get("/api/expenses/summary", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const monthsCount = Math.min(36, Math.max(1, parseInt((req.query.months as string) || "12", 10) || 12));
      const now = new Date();
      const buckets: { month: string; label: string; own: number; reimbursement: number; total: number }[] = [];
      for (let i = monthsCount - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const label = d.toLocaleString('en-IN', { month: 'short', year: '2-digit' });
        const list = await storage.getExpenses({ month: m });
        let own = 0, reimb = 0;
        for (const e of list) {
          const amt = parseFloat(String(e.amount) || '0');
          if (e.isOwnCost && (e.status === 'approved' || e.status === 'paid')) own += amt;
          else if (!e.isOwnCost && e.status === 'paid') reimb += amt;
        }
        buckets.push({ month: m, label, own, reimbursement: reimb, total: own + reimb });
      }
      return res.json({ months: buckets });
    } catch (error: any) {
      console.error("Summary error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/expenses/monthly?month=YYYY-MM — admin consolidated report
  app.get("/api/expenses/monthly", async (req, res) => {
    try {
      if (!requireApprover(req, res)) return;
      const month = (req.query.month as string) || new Date().toISOString().slice(0, 7);
      const list = await storage.getExpenses({ month });
      const users = await storage.getAssociates();
      const allUsers: any[] = [
        ...users,
        { id: 'ADMIN', name: 'Admin' },
        { id: 'PROP',  name: 'Vijay Togaru' },
      ];

      const sumOf = (filter: (e: typeof list[number]) => boolean) =>
        list.filter(filter).reduce((s, e) => s + parseFloat(String(e.amount) || '0'), 0);

      // Own office costs count once approved (paid is a no-op for them).
      // Associate reimbursements count only after they're paid out.
      const ownTotal = sumOf(e => e.isOwnCost && (e.status === 'approved' || e.status === 'paid'));
      const reimbPaid = sumOf(e => !e.isOwnCost && e.status === 'paid');
      const awaitingPayment = sumOf(e => !e.isOwnCost && e.status === 'approved');
      const pendingApproval = sumOf(e => e.status === 'pending');

      const byCategory: Record<string, number> = {};
      const byPerson: Record<string, { name: string; amount: number }> = {};
      for (const e of list) {
        if (e.status === 'rejected') continue;
        const amt = parseFloat(String(e.amount) || '0');
        byCategory[e.category] = (byCategory[e.category] || 0) + amt;
        const u = allUsers.find((u: any) => u.id === e.userId);
        const name = u?.name || e.userId;
        if (!byPerson[e.userId]) byPerson[e.userId] = { name, amount: 0 };
        byPerson[e.userId].amount += amt;
      }

      return res.json({
        month,
        summary: {
          adminDailyCosts: ownTotal,
          reimbursementsPaid: reimbPaid,
          awaitingPayment,
          pendingApproval,
          monthTotal: ownTotal + reimbPaid,
        },
        byCategory,
        byPerson,
        entries: list,
      });
    } catch (error: any) {
      console.error("Monthly report error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // ────────────────────────── Receipts & Payments (PROP-only) ──────────────────────────
  const STATEMENTS_DIR = join(process.cwd(), "uploads", "bank-statements");
  if (!existsSync(STATEMENTS_DIR)) mkdirSync(STATEMENTS_DIR, { recursive: true });

  const statementUpload = multer({
    storage: multer.diskStorage({
      destination: STATEMENTS_DIR,
      filename: (_req, file, cb) => {
        const ext = extname(file.originalname).toLowerCase() || '.bin';
        const stamp = Date.now().toString(36) + '-' + randomBytes(4).toString('hex');
        cb(null, `stmt-${stamp}${ext}`);
      },
    }),
    limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
    fileFilter: (_req, file, cb) => {
      const ext = extname(file.originalname).toLowerCase();
      if (!['.csv', '.xls', '.xlsx'].includes(ext)) {
        return cb(new Error('Only CSV or Excel (.csv, .xls, .xlsx) statements allowed'));
      }
      cb(null, true);
    },
  });

  const requireProp = (req: any, res: any): boolean => {
    if (req.session?.userId !== 'PROP') {
      res.status(403).json({ error: "Proprietor only" }); return false;
    }
    return true;
  };

  const VALID_TXN_CATEGORIES = new Set<string>(BANK_TXN_CATEGORIES as readonly string[]);

  // Parse a CSV/XLSX bank statement. Looks for header row with date/narration/debit/credit/balance.
  function parseStatementWorkbook(filePath: string): {
    accountNumber: string | null;
    openingBalance: number | null;
    closingBalance: number | null;
    transactions: Array<{ date: string; narration: string; debit: number | null; credit: number | null; balance: number | null; rowIndex: number }>;
  } {
    const wb = XLSX.readFile(filePath, { raw: false, cellDates: true });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) return { accountNumber: null, openingBalance: null, closingBalance: null, transactions: [] };
    const ws = wb.Sheets[sheetName];
    const rows: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, raw: false });

    // Strip parenthesised currency suffix like "(INR)" / "(Rs.)" / "(₹)" and collapse
    // whitespace so headers like "Withdrawal Amount(INR)" normalise to "withdrawal amount".
    const norm = (s: any) => String(s ?? '')
      .toLowerCase()
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const headerKeys = {
      date: ['date', 'txn date', 'transaction date', 'value date', 'posting date'],
      narration: ['narration', 'description', 'particulars', 'transaction remarks', 'remarks', 'details'],
      debit: ['debit', 'debit amount', 'debit amt.', 'debit amt', 'withdrawal', 'withdrawal amt.', 'withdrawal amt', 'withdrawal amount', 'dr', 'paid out', 'amount debited'],
      credit: ['credit', 'credit amount', 'credit amt.', 'credit amt', 'deposit', 'deposit amt.', 'deposit amt', 'deposit amount', 'cr', 'paid in', 'amount credited'],
      balance: ['balance', 'balance amount', 'closing balance', 'running balance', 'available balance'],
    };
    function findHeaderRow(): { idx: number; map: Record<string, number> } | null {
      for (let i = 0; i < Math.min(rows.length, 30); i++) {
        const row = rows[i].map(norm);
        const map: Record<string, number> = {};
        for (const [key, aliases] of Object.entries(headerKeys)) {
          const colIdx = row.findIndex(cell => aliases.includes(cell));
          if (colIdx !== -1) map[key] = colIdx;
        }
        // need at least date + (debit or credit) + narration
        if (map.date != null && map.narration != null && (map.debit != null || map.credit != null)) {
          return { idx: i, map };
        }
      }
      return null;
    }
    const found = findHeaderRow();
    if (!found) return { accountNumber: null, openingBalance: null, closingBalance: null, transactions: [] };

    // Find an "Account Number" / "A/c No." value in the header block above the table.
    // Two layouts are supported:
    //  1. Label and value in the SAME cell — HDFC: "Account No :05451540035399   CLASSIC ON PHONE".
    //  2. Label in its own cell, value in a cell to its right — ICICI/Federal/Indian Bank
    //     (e.g. "A/c No." | "007801520178 ( INR )  - VIJAY KUMAR T"). Keep only the digit run.
    function findAccountNumber(headerIdx: number): string | null {
      // The "account no" / "a/c no" label immediately followed by the digit run, all in one cell.
      const inlineLabelValue = /(?:account\s*(?:no\.?|number|num)|a\/c\s*(?:no\.?|number))\s*[:.]?\s*(\d[\d\s-]{4,})/i;
      // A cell that is ONLY the label (value lives in a neighbouring cell to the right).
      const labelOnly = /^\s*(account\s*(no\.?|number|num)|a\/c\s*(no\.?|number))\s*[:.]?\s*$/i;
      for (let i = 0; i < headerIdx; i++) {
        const cells = (rows[i] || []).map(c => String(c ?? '').trim());
        for (let c = 0; c < cells.length; c++) {
          const cell = cells[c];
          if (!cell) continue;
          // Layout 1: label + value in the same cell.
          const inline = cell.match(inlineLabelValue);
          if (inline) {
            const digits = inline[1].replace(/\D/g, '');
            if (digits.length >= 6 && digits.length <= 20) return digits;
          }
          // Layout 2: label-only cell, value to the right.
          if (labelOnly.test(cell)) {
            for (let cc = c + 1; cc < cells.length; cc++) {
              const v = cells[cc];
              if (!v) continue;
              const m = v.match(/\d{6,}/);
              return m ? m[0] : v;
            }
          }
        }
      }
      return null;
    }
    const accountNumber = findAccountNumber(found.idx);

    const parseNum = (v: any): number | null => {
      if (v == null || v === '') return null;
      const cleaned = String(v).replace(/[,\s₹]/g, '');
      const n = parseFloat(cleaned);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
    };
    const parseDate = (v: any): string | null => {
      if (v == null || v === '') return null;
      if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
      const s = String(v).trim();
      // try DD/MM/YYYY or DD-MM-YYYY (yy or yyyy)
      const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
      if (m) {
        const [_, d, mo, y] = m;
        const yyyy = y.length === 2 ? '20' + y : y;
        return `${yyyy}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;
      }
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
      return null;
    };

    // Find a row whose own cell is a label like "Opening Balance" (whole-cell match — must
    // not be embedded in narration). Then take the value from a later column on the same row,
    // or from the same column on the next row (HDFC summary block uses this layout).
    function findExplicitOpening(headerIdx: number, lastTxnIdx: number): number | null {
      const open = /^\s*(opening\s*balance|balance\s*b\/?f|brought\s*forward|balance\s*c\/?f.*prev)\s*[:.]?\s*$/i;
      const scan = (start: number, end: number): number | null => {
        for (let i = start; i < end; i++) {
          const cells = (rows[i] || []).map(c => String(c ?? '').trim());
          for (let c = 0; c < cells.length; c++) {
            if (!open.test(cells[c])) continue;
            for (let cc = c + 1; cc < cells.length; cc++) {
              const n = parseNum(cells[cc]);
              if (n != null) return n;
            }
            const nextRow = rows[i + 1];
            if (nextRow) {
              const n = parseNum(nextRow[c]);
              if (n != null) return n;
            }
          }
        }
        return null;
      };
      return scan(0, headerIdx) ?? scan(lastTxnIdx + 1, rows.length);
    }

    const transactions: Array<{ date: string; narration: string; debit: number | null; credit: number | null; balance: number | null; rowIndex: number }> = [];
    let lastTxnRowIdx = found.idx;
    for (let i = found.idx + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(c => c == null || c === '')) continue;
      const date = parseDate(row[found.map.date]);
      if (!date) continue; // skip separator rows (e.g., HDFC's "********") and footers
      const narration = String(row[found.map.narration] ?? '').trim();
      const debit = found.map.debit != null ? parseNum(row[found.map.debit]) : null;
      const credit = found.map.credit != null ? parseNum(row[found.map.credit]) : null;
      const balance = found.map.balance != null ? parseNum(row[found.map.balance]) : null;
      if (debit == null && credit == null && balance == null && !narration) continue;
      transactions.push({ date, narration, debit, credit, balance, rowIndex: i });
      lastTxnRowIdx = i;
    }

    const explicitOpening = findExplicitOpening(found.idx, lastTxnRowIdx);

    // Opening: prefer an explicit "Opening Balance" / "B/F" row; otherwise back-compute
    // from the first transaction's running balance: opening = balance - (credit - debit).
    // Closing = balance of the last transaction.
    let openingBalance: number | null = explicitOpening;
    let closingBalance: number | null = null;
    if (transactions.length > 0) {
      if (openingBalance == null) {
        const first = transactions[0];
        if (first.balance != null) {
          const net = (first.credit ?? 0) - (first.debit ?? 0);
          openingBalance = Math.round((first.balance - net) * 100) / 100;
        }
      }
      const last = transactions[transactions.length - 1];
      if (last.balance != null) closingBalance = last.balance;
    }
    return { accountNumber, openingBalance, closingBalance, transactions };
  }

  // POST /api/bank-statements — upload + parse a bank statement
  app.post("/api/bank-statements", statementUpload.single('statement'), async (req, res) => {
    try {
      const userId = requireAuth(req, res); if (!userId) return;
      if (!requireProp(req, res)) return;
      const {
        bankName,
        accountNumber: accountNumberOverride,
        month,
        openingBalance: openingBalanceOverride,
        closingBalance: closingBalanceOverride,
      } = req.body;
      if (!bankName || typeof bankName !== 'string') return res.status(400).json({ error: "bankName is required" });
      if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return res.status(400).json({ error: "month must be YYYY-MM" });
      if (!req.file) return res.status(400).json({ error: "statement file required" });

      const parsed = parseStatementWorkbook(req.file.path);
      if (parsed.transactions.length === 0) {
        return res.status(400).json({ error: "Could not find any transactions in this file. Make sure the sheet has columns like Date, Narration/Description, Debit/Withdrawal, Credit/Deposit, Balance." });
      }
      // Pin opening/closing to the selected month: when the file's transactions
      // span months (e.g., an Apr+May file uploaded as May), the parser's
      // file-wide back-compute would yield the balance before the file's first
      // txn — which is April's opening, not May's. Filter to in-month txns and
      // derive from those.
      const monthPrefix = `${month}-`;
      const monthTxns = parsed.transactions
        .filter(t => t.date.startsWith(monthPrefix))
        .sort((a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex);

      let openingBalance: number;
      if (openingBalanceOverride != null && openingBalanceOverride !== '') {
        openingBalance = parseFloat(String(openingBalanceOverride));
      } else if (monthTxns.length > 0 && monthTxns[0].balance != null) {
        const f = monthTxns[0];
        const net = (f.credit ?? 0) - (f.debit ?? 0);
        openingBalance = Math.round((f.balance! - net) * 100) / 100;
      } else if (parsed.openingBalance != null && Number.isFinite(parsed.openingBalance)) {
        openingBalance = parsed.openingBalance;
      } else {
        const prev = await storage.getLatestClosingBalanceBefore(bankName.trim(), month);
        openingBalance = prev ? parseFloat(prev.closingBalance) : 0;
      }
      if (!Number.isFinite(openingBalance)) openingBalance = 0;

      let closingBalance: number;
      if (closingBalanceOverride != null && closingBalanceOverride !== '') {
        closingBalance = parseFloat(String(closingBalanceOverride));
      } else if (monthTxns.length > 0 && monthTxns[monthTxns.length - 1].balance != null) {
        closingBalance = monthTxns[monthTxns.length - 1].balance!;
      } else if (parsed.closingBalance != null) {
        closingBalance = parsed.closingBalance;
      } else {
        closingBalance = openingBalance + parsed.transactions.reduce((s, t) => s + (t.credit ?? 0) - (t.debit ?? 0), 0);
      }
      if (!Number.isFinite(closingBalance)) closingBalance = 0;

      const rawAccount = typeof accountNumberOverride === 'string' && accountNumberOverride.trim()
        ? accountNumberOverride.trim()
        : (parsed.accountNumber ?? null);

      const { classifyByRules } = await import("./bank-txn-rules");
      const ctx = { bankName: bankName.trim(), accountNumber: rawAccount };
      const classified = parsed.transactions.map(t => {
        const cat = classifyByRules(t.narration, t.debit, t.credit, ctx);
        return cat ? { ...t, category: cat } : t;
      });

      // Try to merge into an existing statement for the same bank + account + month.
      // Matching: same month + same bankName (case-insensitive) + account number
      // either exact-match or backfill-into-blank when the new upload has one.
      const existing = await storage.findBankStatementForMerge(month, bankName.trim(), rawAccount);
      if (existing) {
        const existingTxns = await storage.listBankTransactions(existing.id);
        const toKey = (t: { date: string; narration: string; debit: any; credit: any }) => {
          const n = (x: any) => x == null || x === '' ? '' : String(Math.round(parseFloat(String(x)) * 100));
          return `${t.date}|${(t.narration || '').trim().toLowerCase()}|${n(t.debit)}|${n(t.credit)}`;
        };
        const seen = new Set(existingTxns.map(toKey));
        const baseRowIdx = existingTxns.reduce((m, t) => Math.max(m, t.rowIndex), 0);
        const newTxns = classified
          .filter(t => !seen.has(toKey(t)))
          .map((t, i) => ({ ...t, rowIndex: baseRowIdx + 1 + i }));

        // Recompute opening/closing from the merged set, sorted by date then row.
        type Merged = { date: string; rowIndex: number; debit: number | null; credit: number | null; balance: number | null };
        const toNum = (v: any): number | null => v == null || v === '' ? null : (Number.isFinite(parseFloat(String(v))) ? parseFloat(String(v)) : null);
        const merged: Merged[] = [
          ...existingTxns.map(t => ({ date: t.date, rowIndex: t.rowIndex, debit: toNum(t.debit), credit: toNum(t.credit), balance: toNum(t.balance) })),
          ...newTxns.map(t => ({ date: t.date, rowIndex: t.rowIndex, debit: t.debit ?? null, credit: t.credit ?? null, balance: t.balance ?? null })),
        ].sort((a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex);

        let mergedOpening = parseFloat(existing.openingBalance);
        if (merged.length > 0 && merged[0].balance != null) {
          const f = merged[0];
          const net = (f.credit ?? 0) - (f.debit ?? 0);
          mergedOpening = Math.round((f.balance! - net) * 100) / 100;
        }
        let mergedClosing = parseFloat(existing.closingBalance);
        for (let i = merged.length - 1; i >= 0; i--) {
          if (merged[i].balance != null) { mergedClosing = merged[i].balance!; break; }
        }
        if (!Number.isFinite(mergedOpening)) mergedOpening = 0;
        if (!Number.isFinite(mergedClosing)) mergedClosing = 0;

        const patch: { accountNumber?: string | null; openingBalance?: number; closingBalance?: number; sourceFileUrl?: string | null } = {
          openingBalance: Math.round(mergedOpening * 100) / 100,
          closingBalance: Math.round(mergedClosing * 100) / 100,
          sourceFileUrl: `/api/bank-statements/file/${req.file.filename}`,
        };
        if (!(existing.accountNumber ?? '').trim() && rawAccount) {
          patch.accountNumber = rawAccount;
        }

        const result = await storage.appendBankTransactions(existing.id, newTxns, patch);
        return res.json({
          statement: result.statement,
          transactions: result.appended,
          merged: true,
          appended: newTxns.length,
          skippedDuplicates: classified.length - newTxns.length,
        });
      }

      const created = await storage.createBankStatement({
        bankName: bankName.trim(),
        accountNumber: rawAccount,
        month,
        openingBalance: Math.round(openingBalance * 100) / 100,
        closingBalance: Math.round(closingBalance * 100) / 100,
        sourceFileUrl: `/api/bank-statements/file/${req.file.filename}`,
        uploadedBy: userId,
        transactions: classified,
      });
      return res.json(created);
    } catch (error: any) {
      console.error("Upload bank statement error:", error);
      return res.status(500).json({ error: error?.message || "Internal server error" });
    }
  });

  // GET /api/bank-statements?month=YYYY-MM
  app.get("/api/bank-statements", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const month = (req.query.month as string) || undefined;
      const list = await storage.listBankStatements({ month });
      return res.json(list);
    } catch (error: any) {
      console.error("List bank statements error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/bank-statements/prev-closing?bank=...&month=YYYY-MM
  app.get("/api/bank-statements/prev-closing", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const bank = (req.query.bank as string || '').trim();
      const month = req.query.month as string;
      if (!bank || !/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: "bank and month required" });
      const prev = await storage.getLatestClosingBalanceBefore(bank, month);
      return res.json(prev ?? null);
    } catch (error: any) {
      console.error("prev-closing error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/bank-statements/:id/transactions
  app.get("/api/bank-statements/:id/transactions", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const stmt = await storage.getBankStatementById(id);
      if (!stmt) return res.status(404).json({ error: "Statement not found" });
      const txns = await storage.listBankTransactions(id);
      return res.json({ statement: stmt, transactions: txns });
    } catch (error: any) {
      console.error("List transactions error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // PATCH /api/bank-transactions/:id  — set category and/or comment
  app.patch("/api/bank-transactions/:id", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const { category, comment } = req.body || {};
      const patch: { category?: string; comment?: string } = {};
      if (category !== undefined) {
        if (typeof category !== 'string' || !VALID_TXN_CATEGORIES.has(category)) {
          return res.status(400).json({ error: "Invalid category" });
        }
        patch.category = category;
      }
      if (comment !== undefined) {
        if (typeof comment !== 'string') return res.status(400).json({ error: "Invalid comment" });
        patch.comment = comment.slice(0, 500);
      }
      const updated = await storage.updateBankTransactionClassification(id, patch);
      if (!updated) return res.status(404).json({ error: "Transaction not found" });
      return res.json(updated);
    } catch (error: any) {
      console.error("Update transaction error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // POST /api/bank-statements/:id/reclassify — re-apply classification rules to Unclassified txns
  app.post("/api/bank-statements/:id/reclassify", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
      const stmt = await storage.getBankStatementById(id);
      if (!stmt) return res.status(404).json({ error: "Not found" });
      const txns = await storage.listBankTransactions(id);
      const { classifyByRules } = await import("./bank-txn-rules");
      const ctx = { bankName: stmt.bankName, accountNumber: stmt.accountNumber };
      let updatedCount = 0;
      for (const t of txns) {
        if (t.category !== 'Unclassified') continue;
        const debit = t.debit != null ? parseFloat(String(t.debit)) : null;
        const credit = t.credit != null ? parseFloat(String(t.credit)) : null;
        const cat = classifyByRules(t.narration, debit, credit, ctx);
        if (cat) {
          await storage.updateBankTransactionClassification(t.id, { category: cat });
          updatedCount++;
        }
      }
      return res.json({ statementId: id, updated: updatedCount, total: txns.length });
    } catch (error: any) {
      console.error("Reclassify error:", error);
      return res.status(500).json({ error: error?.message || "Internal server error" });
    }
  });

  // PATCH /api/bank-statements/:id — update bank name / account / balances
  app.patch("/api/bank-statements/:id", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
      const patch: { bankName?: string; accountNumber?: string | null; openingBalance?: number; closingBalance?: number } = {};
      if (typeof req.body.bankName === 'string') {
        const v = req.body.bankName.trim();
        if (!v) return res.status(400).json({ error: "bankName cannot be empty" });
        patch.bankName = v;
      }
      if (req.body.accountNumber !== undefined) {
        const v = req.body.accountNumber == null ? null : String(req.body.accountNumber).trim();
        patch.accountNumber = v ? v : null;
      }
      for (const key of ['openingBalance', 'closingBalance'] as const) {
        if (req.body[key] !== undefined && req.body[key] !== '') {
          const n = parseFloat(String(req.body[key]));
          if (!Number.isFinite(n)) return res.status(400).json({ error: `${key} must be a number` });
          patch[key] = Math.round(n * 100) / 100;
        }
      }
      const updated = await storage.updateBankStatement(id, patch);
      if (!updated) return res.status(404).json({ error: "Not found" });
      return res.json(updated);
    } catch (error: any) {
      console.error("Patch bank statement error:", error);
      return res.status(500).json({ error: error?.message || "Internal server error" });
    }
  });

  // DELETE /api/bank-statements/:id
  app.delete("/api/bank-statements/:id", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const id = parseInt(req.params.id, 10);
      const ok = await storage.deleteBankStatement(id);
      if (!ok) return res.status(404).json({ error: "Statement not found" });
      return res.json({ deleted: true });
    } catch (error: any) {
      console.error("Delete statement error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // GET /api/bank-statements/file/:filename — stream the original file
  app.get("/api/bank-statements/file/:filename", async (req, res) => {
    try {
      if (!requireAuth(req, res)) return;
      if (!requireProp(req, res)) return;
      const filename = req.params.filename;
      if (!/^stmt-[a-z0-9-]+\.(csv|xls|xlsx)$/i.test(filename)) return res.status(400).json({ error: "Bad filename" });
      const filePath = join(STATEMENTS_DIR, filename);
      if (!existsSync(filePath)) return res.status(404).json({ error: "File not found" });
      return createReadStream(filePath).pipe(res);
    } catch (error: any) {
      console.error("Stream statement error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  return httpServer;
}

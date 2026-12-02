import { prisma } from "../../config/database.config";
import { renderResumeTemplate } from "../../helpers/templates/renderer.helper";
import puppeteer from "puppeteer";
import HTMLtoDOCX from "html-to-docx";
import path from "path";
import fs from "fs";
import OpenAI from "openai";
import { generatePublicId } from "../../helpers/generatePublicId";
const { PDFParse } = require("pdf-parse");
import mammoth from "mammoth";
import { ParsedResumeData } from "../../types/resume.type";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const PREVIEW_DIR = path.join(process.cwd(), "uploads", "previews");

// 1. Get Templates
export const getTemplatesService = async (filters?: { tier?: string; category?: string }) => {
    const templates = await prisma.resume_templates.findMany({
        where: {
            status: true,
            ...(filters?.tier && { tier: filters.tier }),
        },
        orderBy: { id: "asc" },
    });

    if (!filters?.category) return templates;

    return templates.filter((t) => {
        const cats = Array.isArray(t.categories) ? (t.categories as string[]) : [];
        return cats.includes(filters.category!);
    });
};

// 2. Get ALL Resumes for a specific user
export const getAllResumesService = async (userId: number) => {
    const [resumes, maxResumes] = await Promise.all([
        prisma.resume_builder.findMany({
            where: { userId },
            include: {
                resume_templates: {
                    select: { id: true, name: true, templateKey: true, preview: true },
                },
                resume_education: { select: { id: true }, take: 1 },
                resume_experience: { select: { id: true }, take: 1 },
                resume_skills: { select: { id: true }, take: 1 },
            },
            orderBy: { updatedAt: "desc" },
        }),
        getActiveUserResumeLimit(userId),
    ]);

    const formattedResumes = resumes.map((resume) => {
        const sections = {
            basicInfo: Boolean(resume.fullName && resume.phone && resume.country && resume.city),
            education: resume.resume_education.length > 0,
            experience: resume.resume_experience.length > 0,
            skills: resume.resume_skills.length > 0,
            summary: Boolean(resume.summary && resume.summary.trim().length > 10),
        };

        const totalSections = Object.keys(sections).length;
        const completedCount = Object.values(sections).filter(Boolean).length;
        const progressPercentage = Math.round((completedCount / totalSections) * 100);

        const { resume_education, resume_experience, resume_skills, ...rest } = resume;

        return {
            ...rest,
            progressPercentage,
            isDraft: progressPercentage < 100,
        };
    });

    return {
        resumes: formattedResumes,
        maxResumes,
    };
};

// 3. Get a Single Resume draft — now looked up by publicId
export const getResumeByIdService = async (userId: number, publicId: string) => {
    const resume = await prisma.resume_builder.findFirst({
        where: { publicId, userId },
        include: {
            resume_templates: true,
            resume_education: true,
            resume_experience: true,
            resume_skills: true,
        },
    });

    if (!resume) throw new Error("Resume draft not found.");

    return resume;
};

// 4. Create a new Resume — seed with account defaults from user
export const createResumeBuilderService = async (
    userId: number,
    data: { templateId: number | string; name?: string }
) => {
    const resumeCount = await prisma.resume_builder.count({ where: { userId } });
    const maxResumes = await getActiveUserResumeLimit(userId);

    if (resumeCount >= maxResumes) {
        throw new Error(`You have reached your limit of ${maxResumes} resumes.`);
    }

    let templateIdToUse = data.templateId ? Number(data.templateId) : null;
    if (!templateIdToUse) {
        const defaultTemplate = await prisma.resume_templates.findFirst({
            where: { status: true },
            orderBy: { id: "asc" },
        });
        if (!defaultTemplate) throw new Error("No active resume templates found.");
        templateIdToUse = defaultTemplate.id;
    }

    const account = await prisma.user.findUnique({ where: { id: userId } });

    const publicId = generatePublicId();

    return prisma.resume_builder.create({
        data: {
            publicId,
            userId,
            templateId: templateIdToUse,
            name: data.name || `My Resume ${resumeCount + 1}`,
            fullName: account?.name || "",
            email: account?.email || "",
            phone: account?.phone || "",
        },
    });
};

// 5. Update a specific resume (template/name)
export const updateResumeBuilderService = async (
    userId: number,
    publicId: string,
    data: { templateId?: number | string; name?: string }
) => {
    const resume = await prisma.resume_builder.findFirst({ where: { publicId, userId } });
    if (!resume) throw new Error("Resume draft not found.");

    const updateData: any = {};
    if (data.name) updateData.name = data.name;

    if (data.templateId) {
        const template = await prisma.resume_templates.findFirst({
            where: { id: Number(data.templateId), status: true },
        });
        if (!template) throw new Error("Template not found.");

        if (template.tier === "paid") {
            const activeMembership = await prisma.membership.findFirst({
                where: { userId, status: "ACTIVE", endDate: { gt: new Date() } },
            });
            if (!activeMembership) {
                throw new Error("This is a premium template. Please upgrade your plan to use it.");
            }
        }

        updateData.templateId = Number(data.templateId);
    }

    return prisma.resume_builder.update({ where: { id: resume.id }, data: updateData });
};

// 6. Delete a specific resume — cascades automatically now
export const removeResumeBuilderService = async (userId: number, publicId: string) => {
    const resume = await prisma.resume_builder.findFirst({ where: { publicId, userId } });
    if (!resume) throw new Error("Resume draft not found.");

    await prisma.resume_builder.delete({ where: { id: resume.id } });
    return { message: "Resume draft deleted successfully." };
};

// 7. Preview
export const previewResumeService = async (userId: number, publicId: string) => {
    const resume = await getResumeByIdService(userId, publicId);
    const templateKey = resume.resume_templates?.templateKey || "classic";

    const renderData = {
        firstName: resume.fullName?.split(" ")[0] || "",
        lastName: resume.fullName?.split(" ").slice(1).join(" ") || "",
        email: resume.email,
        phone: resume.phone,
        photoUrl: resume.profilePhoto || "",
        city: resume.city,
        state: resume.state,
        country: resume.country,
        linkedin: resume.linkedin,
        github: resume.github,
        resume_builder: { summary: resume.summary },
        candidate_education: (resume.resume_education || []).map((e: any) => ({
            instituteName: e.school,
            courseDegree: e.degree,
            educationLevel: e.educationLevel,
            startMonth: e.startMonth || (e.startDate ? String(new Date(e.startDate).getMonth() + 1).padStart(2, "0") : ""),
            startYear: e.startYear || (e.startDate ? String(new Date(e.startDate).getFullYear()) : ""),
            endMonth: e.endMonth || (e.endDate ? String(new Date(e.endDate).getMonth() + 1).padStart(2, "0") : ""),
            endYear: e.endYear || (e.endDate ? String(new Date(e.endDate).getFullYear()) : ""),
            currentlyStudying: e.isCurrent,
            grade: e.gpa,
        })),
        candidate_experience: (resume.resume_experience || []).map((e: any) => ({
            companyName: e.company,
            jobTitle: e.role,
            location: e.location,
            employmentType: e.employmentType,
            startMonth: e.startMonth || (e.startDate ? String(new Date(e.startDate).getMonth() + 1).padStart(2, "0") : ""),
            startYear: e.startYear || (e.startDate ? String(new Date(e.startDate).getFullYear()) : ""),
            endMonth: e.endMonth || (e.endDate ? String(new Date(e.endDate).getMonth() + 1).padStart(2, "0") : ""),
            endYear: e.endYear || (e.endDate ? String(new Date(e.endDate).getFullYear()) : ""),
            description: e.description,
            currentlyWorking: e.isCurrent,
        })),
        candidate_skills: (resume.resume_skills || []).map((s: any) => ({ skillName: s.name })),
    };

    const html = renderResumeTemplate(templateKey, renderData);
    return { html, resumeName: resume.name || "Untitled Resume" };
};

// 8. Download
const isFreeDownloadEnabled = process.env.FREE_RESUME_DOWNLOAD === "true";

export const downloadResumeService = async (userId: number, publicId: string, format: string = "pdf") => {
    if (!isFreeDownloadEnabled) {
        const activeMembership = await prisma.membership.findFirst({
            where: {
                userId,
                status: "ACTIVE",
                endDate: { gt: new Date() },
            },
        });


        if (!activeMembership) {
            throw new Error("Please upgrade your plan to download resumes.");
        }
    }

    const { html, resumeName } = await previewResumeService(userId, publicId);

    let file: Buffer | Uint8Array | ArrayBuffer;
    if (format === "docx") {
        file = (await HTMLtoDOCX(html, null, { table: { row: { cantSplit: true } }, footer: true, pageNumber: true })) as unknown as Buffer;
    } else {
        const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
        try {
            const page = await browser.newPage();
            await page.emulateMediaType("print");
            await page.setContent(html, { waitUntil: ["load", "networkidle0"] as any });
            await page.evaluateHandle("document.fonts.ready");
            file = await page.pdf({
                format: "A4",
                printBackground: true,
                preferCSSPageSize: true,
                margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
            });
        } finally {
            await browser.close();
        }
    }

    return { file, resumeName };
};

const thumbnailGenerationLocks = new Map<string, Promise<string>>();

export const generateResumeThumbnailService = async (userId: number, publicId: string) => {
    const existing = thumbnailGenerationLocks.get(publicId);
    if (existing) {
        await existing.catch(() => { });
    }

    const runGeneration = async (): Promise<string> => {
        const { html } = await previewResumeService(userId, publicId);

        if (!fs.existsSync(PREVIEW_DIR)) {
            fs.mkdirSync(PREVIEW_DIR, { recursive: true });
        }

        const fileName = `resume-${publicId}-${Date.now()}.jpg`;
        const filePath = path.join(PREVIEW_DIR, fileName);

        const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
        try {
            const page = await browser.newPage();
            await page.setViewport({ width: 397, height: 562, deviceScaleFactor: 1 });
            await page.setContent(html, { waitUntil: "load" });
            await page.evaluateHandle('document.fonts.ready');
            await page.screenshot({ path: filePath, type: "jpeg", quality: 70, fullPage: true });
        } finally {
            await browser.close();
        }

        const publicPath = `/uploads/previews/${fileName}`;

        const existingRecord = await prisma.resume_builder.findFirst({
            where: { publicId, userId },
            select: { id: true, previewImage: true },
        });
        if (existingRecord?.previewImage) {
            const oldFilePath = path.join(process.cwd(), existingRecord.previewImage);
            if (fs.existsSync(oldFilePath)) {
                fs.unlink(oldFilePath, () => { });
            }
        }

        await prisma.resume_builder.update({
            where: { publicId },
            data: { previewImage: publicPath },
        });

        return publicPath;
    };

    const generation = runGeneration();
    thumbnailGenerationLocks.set(publicId, generation);

    try {
        return await generation;
    } finally {
        if (thumbnailGenerationLocks.get(publicId) === generation) {
            thumbnailGenerationLocks.delete(publicId);
        }
    }
};

// --- Basic Info ---
export const getBasicInfoService = async (userId: number, publicId: string) => {
    if (!publicId) throw new Error("Invalid resume ID.");
    const resume = await prisma.resume_builder.findFirst({
        where: { publicId, userId },
        select: {
            id: true, fullName: true, email: true, phone: true, profilePhoto: true,
            country: true, state: true, city: true, zipCode: true, linkedin: true, github: true,
        },
    });
    if (!resume) throw new Error("Resume draft not found.");
    return resume;
};

export const updateBasicInfoService = async (
    userId: number,
    publicId: string,
    data: any,
    profilePhotoPath?: string
) => {
    const requiredFields = ["fullName", "phone", "country", "state", "city"];
    const missing = requiredFields.filter((f) => !data[f]?.toString().trim());
    if (missing.length > 0) throw new Error(`Missing required fields: ${missing.join(", ")}`);

    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
        throw new Error("Please enter a valid email address.");
    }

    if (data.phone) {
        const digits = data.phone.replace(/[\s\-()]/g, "");
        if (!/^\+?\d{7,15}$/.test(digits)) {
            throw new Error("Please enter a valid phone number.");
        }
    }

    const resume = await prisma.resume_builder.findFirst({ where: { publicId, userId } });
    if (!resume) throw new Error("Resume draft not found.");

    return prisma.resume_builder.update({
        where: { publicId },
        data: {
            fullName: data.fullName,
            email: data.email,
            phone: data.phone,
            country: data.country,
            state: data.state,
            city: data.city,
            zipCode: data.zipCode,
            linkedin: data.linkedin,
            github: data.github,
            ...(profilePhotoPath && { profilePhoto: profilePhotoPath }),
        },
    });
};

// --- Education — scoped to internal resumeId, resolved via publicId ---
export const getEducationList = async (userId: number, publicId: string) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    return prisma.resume_education.findMany({ where: { resumeId }, orderBy: { startDate: "desc" } });
};

export const addEducation = async (userId: number, publicId: string, data: any) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    return prisma.resume_education.create({
        data: {
            resumeId,
            school: data.school,
            degree: data.degree,
            educationLevel: data.educationLevel,
            startDate: data.startDate ? new Date(data.startDate) : null,
            endDate: data.endDate ? new Date(data.endDate) : null,
            isCurrent: !!data.isCurrent,
            gpa: data.gpa,
        },
    });
};

export const updateEducation = async (userId: number, publicId: string, id: number, data: any) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_education.findFirst({ where: { id, resumeId } });
    if (!existing) throw new Error("Education record not found");

    return prisma.resume_education.update({
        where: { id },
        data: {
            school: data.school,
            degree: data.degree,
            educationLevel: data.educationLevel,
            startDate: data.startDate ? new Date(data.startDate) : null,
            endDate: data.endDate ? new Date(data.endDate) : null,
            isCurrent: !!data.isCurrent,
            gpa: data.gpa,
        },
    });
};

export const deleteEducation = async (userId: number, publicId: string, id: number) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_education.findFirst({ where: { id, resumeId } });
    if (!existing) throw new Error("Education record not found");

    await prisma.resume_education.delete({ where: { id } });
    return { message: "Education deleted successfully" };
};

// --- Experience ---
export const getExperienceList = async (userId: number, publicId: string) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    return prisma.resume_experience.findMany({ where: { resumeId }, orderBy: { startDate: "desc" } });
};

export const addExperience = async (userId: number, publicId: string, data: any) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    return prisma.resume_experience.create({
        data: {
            resumeId,
            company: data.company,
            role: data.role,
            location: data.location,
            employmentType: data.employmentType,
            startDate: data.startDate ? new Date(data.startDate) : null,
            endDate: data.endDate ? new Date(data.endDate) : null,
            isCurrent: !!data.isCurrent,
            description: data.description,
        },
    });
};

export const updateExperience = async (userId: number, publicId: string, id: number, data: any) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_experience.findFirst({ where: { id, resumeId } });
    if (!existing) throw new Error("Experience record not found");

    return prisma.resume_experience.update({
        where: { id },
        data: {
            company: data.company,
            role: data.role,
            location: data.location,
            employmentType: data.employmentType,
            startDate: data.startDate ? new Date(data.startDate) : null,
            endDate: data.endDate ? new Date(data.endDate) : null,
            isCurrent: !!data.isCurrent,
            description: data.description,
        },
    });
};

export const deleteExperience = async (userId: number, publicId: string, id: number) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_experience.findFirst({ where: { id, resumeId } });
    if (!existing) throw new Error("Experience record not found");

    await prisma.resume_experience.delete({ where: { id } });
    return { message: "Experience deleted successfully" };
};

export const getExperienceDescriptionSuggestionsService = async (
    userId: number,
    publicId: string,
    experienceInput: { role: string; company: string; employmentType?: string },
    excludeBullets: string[] = []
) => {
    await assertResumeOwnership(userId, publicId);

    const { role, company, employmentType } = experienceInput;

    if (!role?.trim()) {
        return { bullets: [] };
    }

    let activeExcludes = excludeBullets;
    if (activeExcludes.length > 20) {
        activeExcludes = [];
    }

    const fetchFromAI = async (exclusionList: string[]) => {
        const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            temperature: 0.85,
            messages: [
                {
                    role: "system",
                    content: `You are an expert resume writer. Given a job title and company, generate realistic, achievement-oriented resume bullet points that someone in this role would plausibly have accomplished.

STRICT RULES:
1. DO NOT repeat any bullet listed in "EXCLUDE_LIST".
2. Each bullet must start with a strong action verb (e.g., "Led", "Developed", "Optimized", "Managed").
3. Keep each bullet under 20 words.
4. Focus on measurable impact where plausible (percentages, time saved, team size) but do not fabricate specific company names or confidential data.
5. Generate exactly 6 bullets, tailored to the specific role and domain (e.g., a "Sales Manager" gets sales bullets, not engineering bullets).
6. Output format MUST be a valid JSON object: {"bullets": ["Bullet 1", "Bullet 2"]}`,
                },
                {
                    role: "user",
                    content: `Job Title: ${role}
Company: ${company || "N/A"}
Employment Type: ${employmentType || "N/A"}
EXCLUDE_LIST: ${JSON.stringify(exclusionList)}`,
                },
            ],
            response_format: { type: "json_object" },
        });

        const parsed = JSON.parse(completion.choices[0].message.content || "{}");
        return Array.isArray(parsed.bullets) ? parsed.bullets : [];
    };

    try {
        const bullets = await fetchFromAI(activeExcludes);
        return { bullets: bullets.slice(0, 6) };
    } catch (err: any) {
        console.error("OpenAI Description Suggestion Error:", err?.message || err);
        return { bullets: [] };
    }
};

// --- Skills ---
export const getSkillsList = async (userId: number, publicId: string) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    return prisma.resume_skills.findMany({ where: { resumeId }, orderBy: { id: "asc" } });
};

export const addSkill = async (userId: number, publicId: string, name: string) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_skills.findFirst({ where: { resumeId, name: { equals: name } } });
    if (existing) throw new Error("Skill already added");

    return prisma.resume_skills.create({ data: { resumeId, name } });
};

export const deleteSkill = async (userId: number, publicId: string, id: number) => {
    const resumeId = await assertResumeOwnership(userId, publicId);
    const existing = await prisma.resume_skills.findFirst({ where: { id, resumeId } });
    if (!existing) throw new Error("Skill not found");

    await prisma.resume_skills.delete({ where: { id } });
    return { message: "Skill deleted successfully" };
};

export const getSkillSuggestionsService = async (
    userId: number,
    publicId: string,
    excludeSkills: string[] = []
) => {
    const resumeId = await assertResumeOwnership(userId, publicId);

    const primaryExperience = await prisma.resume_experience.findFirst({
        where: { resumeId },
        select: { role: true, description: true },
        orderBy: [
            { isCurrent: "desc" },
            { endDate: "desc" },
            { startDate: "desc" },
            { id: "desc" },
        ],
    });

    const primaryRole = primaryExperience?.role;

    if (!primaryRole) {
        return { role: null, suggestions: [] };
    }

    const existingSkills = await prisma.resume_skills.findMany({
        where: { resumeId },
        select: { name: true },
    });

    const addedSkillNames = existingSkills.map((s) => s.name.toLowerCase());

    let activeExcludes = excludeSkills;
    if (activeExcludes.length > 25) {
        activeExcludes = [];
    }

    const ignoreSet = new Set([
        ...addedSkillNames,
        ...activeExcludes.map((s) => s.toLowerCase()),
    ]);

    let suggestions: string[] = [];

    const fetchFromAI = async (exclusionList: string[]) => {
        const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            temperature: 0.8,
            messages: [
                {
                    role: "system",
                    content: `You are an elite technical recruiter and ATS optimization engine.
Analyze the provided Target Role and Job Summary to identify its core domain (e.g., frontend, backend, UI/UX design, devops, data science, mobile development).

STRICT RULES:
1. DO NOT suggest any skill listed in the "EXCLUDE_LIST".
2. Match the core domain strictly: Suggest ONLY hard skills, tools, software, platforms, and frameworks that directly belong to the candidate's specific job domain. Do NOT cross domains.
3. DO NOT suggest soft skills (e.g., no "Communication", "Problem Solving", "Teamwork").
4. Keep skill names concise (1 to 3 words max).
5. Output format MUST be a valid JSON object with exactly 8 skills: {"skills": ["Skill 1", "Skill 2"]}`,
                },
                {
                    role: "user",
                    content: `Target Role: ${primaryRole}
Job Summary: ${primaryExperience.description || "N/A"}
EXCLUDE_LIST: ${JSON.stringify(exclusionList)}`,
                },
            ],
            response_format: { type: "json_object" },
        });

        const parsed = JSON.parse(completion.choices[0].message.content || "{}");
        return Array.isArray(parsed.skills) ? parsed.skills : [];
    };

    try {
        suggestions = await fetchFromAI(Array.from(ignoreSet));

        let filtered = suggestions.filter((s) => !ignoreSet.has(s.toLowerCase()));

        if (filtered.length < 4) {
            suggestions = await fetchFromAI(addedSkillNames);
            filtered = suggestions.filter((s) => !addedSkillNames.includes(s.toLowerCase()));
        }

        return { role: primaryRole, suggestions: filtered.slice(0, 8) };
    } catch (err: any) {
        console.error("OpenAI Skill Suggestion Error:", err?.message || err);
        return { role: primaryRole, suggestions: [] };
    }
};

// --- Summary ---
export const getSummaryService = async (userId: number, publicId: string) => {
    const resume = await prisma.resume_builder.findFirst({
        where: { publicId, userId },
        select: { name: true, summary: true },
    });
    if (!resume) throw new Error("Resume draft not found.");

    return { resumeName: resume.name, summary: resume.summary || "" };
};

export const updateSummaryService = async (
    userId: number,
    publicId: string,
    data: { resumeName?: string; summary?: string }
) => {
    await assertResumeOwnership(userId, publicId);

    return prisma.resume_builder.update({
        where: { publicId },
        data: {
            summary: data.summary,
            ...(data.resumeName !== undefined && { name: data.resumeName }),
        },
    }).then(() => getSummaryService(userId, publicId));
};

export const getSummarySuggestionsService = async (
    userId: number,
    publicId: string,
    excludeSummaries: string[] = []
) => {
    const resumeId = await assertResumeOwnership(userId, publicId);

    const experience = await prisma.resume_experience.findMany({
        where: { resumeId },
        select: { role: true, company: true, description: true },
        orderBy: [{ isCurrent: "desc" }, { endDate: "desc" }, { startDate: "desc" }],
    });

    if (experience.length === 0) {
        return { suggestions: [] };
    }

    let activeExcludes = excludeSummaries;
    if (activeExcludes.length > 15) {
        activeExcludes = [];
    }

    const experienceText = experience
        .map((e, i) => `${i + 1}. ${e.role} at ${e.company}\n${e.description || "N/A"}`)
        .join("\n\n");

    const fetchFromAI = async (exclusionList: string[]) => {
        const completion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            temperature: 0.85,
            messages: [
                {
                    role: "system",
                    content: `You are an expert resume writer. Given a candidate's full work history, write concise professional summaries for the top of their resume.

STRICT RULES:
1. Each summary must be 2-4 sentences, written in resume style (no "I").
2. Base each summary on the candidate's actual roles and accomplishments across ALL listed experience, not just one job.
3. DO NOT repeat any summary listed in "EXCLUDE_LIST", and avoid near-identical phrasing to it.
4. Vary the angle across the 3 summaries (e.g., technical strengths, measurable impact, leadership/collaboration) where the experience supports it.
5. Generate exactly 3 summaries.
6. Output format MUST be a valid JSON object: {"summaries": ["Summary 1", "Summary 2", "Summary 3"]}`,
                },
                {
                    role: "user",
                    content: `Work History:\n${experienceText}\n\nEXCLUDE_LIST: ${JSON.stringify(exclusionList)}`,
                },
            ],
            response_format: { type: "json_object" },
        });

        const parsed = JSON.parse(completion.choices[0].message.content || "{}");
        return Array.isArray(parsed.summaries) ? parsed.summaries : [];
    };

    try {
        const suggestions = await fetchFromAI(activeExcludes);
        return { suggestions: suggestions.slice(0, 3) };
    } catch (err: any) {
        console.error("OpenAI Summary Suggestion Error:", err?.message || err);
        return { suggestions: [] };
    }
};

// --- Progress ---
export const getResumeProgressService = async (userId: number, publicId: string) => {
    const resume = await prisma.resume_builder.findFirst({
        where: { publicId, userId },
        select: {
            fullName: true, phone: true, country: true, city: true, summary: true,
            resume_education: { select: { id: true }, take: 1 },
            resume_experience: { select: { id: true }, take: 1 },
            resume_skills: { select: { id: true }, take: 1 },
        },
    });

    if (!resume) throw new Error("Resume draft not found.");

    const sections = {
        basicInfo: Boolean(resume.fullName && resume.phone && resume.country && resume.city),
        education: resume.resume_education.length > 0,
        experience: resume.resume_experience.length > 0,
        skills: resume.resume_skills.length > 0,
        summary: Boolean(resume.summary?.trim()),
    };

    const totalSections = Object.keys(sections).length;
    const completedCount = Object.values(sections).filter(Boolean).length;
    const progressPercentage = Math.round((completedCount / totalSections) * 100);

    return { sections, completedCount, totalSections, progressPercentage };
};

// Helper — confirm the resume belongs to this user, return the INTERNAL numeric id
async function assertResumeOwnership(userId: number, publicId: string): Promise<number> {
    const resume = await prisma.resume_builder.findFirst({
        where: { publicId, userId },
        select: { id: true },
    });
    if (!resume) throw new Error("Resume draft not found or access denied.");
    return resume.id;
}

export const getActiveUserResumeLimit = async (userId: number): Promise<number> => {
    const [activeMembership, user] = await Promise.all([
        prisma.membership.findFirst({
            where: { userId, status: "ACTIVE", endDate: { gt: new Date() } },
            include: { membership_plan: true },
            orderBy: { createdAt: "desc" },
        }),
        prisma.user.findUnique({ where: { id: userId }, select: { extraResumeLimit: true } }),
    ]);

    const baseLimit = activeMembership?.membership_plan?.resumeLimit ?? 15;
    return baseLimit + (user?.extraResumeLimit ?? 0);
};

async function extractTextFromFile(buffer: Buffer, mimetype: string): Promise<string> {
    if (mimetype === "application/pdf") {
        const parser = new PDFParse({ data: buffer });
        try {
            const result = await parser.getText();
            return result.text;
        } finally {
            await parser.destroy();
        }
    }
    if (mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
        const result = await mammoth.extractRawText({ buffer });
        return result.value;
    }
    throw new Error("Unsupported file type.");
}

async function extractResumeDataWithAI(resumeText: string): Promise<ParsedResumeData> {
    const completion = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        temperature: 0.1,
        messages: [
            {
                role: "system",
                content: `You are a resume parsing engine. Extract structured data from the resume text provided.

STRICT RULES:
1. Only extract information that is actually present in the text — never invent, guess, or fabricate any value.
2. If a field cannot be confidently found in the text, set it to null (for strings/dates) or an empty array (for lists) — never leave a field out of the JSON structure.
3. Dates must be in "YYYY-MM-DD" format if a full date is available, or "YYYY-MM-01" if only month/year is available, or null if not determinable.
4. isCurrent should be true only if the text explicitly indicates the position/education is ongoing (e.g. "Present", "Current").
5. Skills should be a flat array of individual skill names/technologies, deduplicated.
6. Summary should be the candidate's existing professional summary/objective if the resume has one, worded exactly as close to the original as reasonable; otherwise null (do not write a new one).
7. Phone numbers must contain digits only, with no spaces, dashes, parentheses, or dots — a "+" prefix for a country code is allowed if present in the source text, otherwise omit it (e.g. "+91 98765-43210" becomes "+919876543210", "98765 43210" becomes "9876543210").
8. Output ONLY a valid JSON object matching this exact structure, with no other text:
{
  "basicInfo": { "fullName": "", "email": "", "phone": "", "country": "", "state": "", "city": "", "zipCode": "", "linkedin": "", "github": "" },
  "summary": "",
  "education": [{ "school": "", "degree": "", "educationLevel": "", "startDate": "", "endDate": "", "isCurrent": false, "gpa": "" }],
  "experience": [{ "company": "", "role": "", "location": "", "employmentType": "", "startDate": "", "endDate": "", "isCurrent": false, "description": "" }],
  "skills": []
}`,
            },
            {
                role: "user",
                content: `Resume text:\n\n${resumeText.slice(0, 15000)}`,
            },
        ],
        response_format: { type: "json_object" },
    });

    const parsed = JSON.parse(completion.choices[0].message.content || "{}");
    return parsed as ParsedResumeData;
}

export const uploadAndParseResumeService = async (
    userId: number,
    file: { buffer: Buffer; mimetype: string }
) => {
    const resumeCount = await prisma.resume_builder.count({ where: { userId } });
    const maxResumes = await getActiveUserResumeLimit(userId);
    if (resumeCount >= maxResumes) {
        throw new Error(`You have reached your limit of ${maxResumes} resumes.`);
    }

    const resumeText = await extractTextFromFile(file.buffer, file.mimetype);
    if (!resumeText.trim()) {
        throw new Error("Could not extract any text from the uploaded file.");
    }

    const parsed = await extractResumeDataWithAI(resumeText);

    const defaultTemplate = await prisma.resume_templates.findFirst({
        where: { status: true },
        orderBy: { id: "asc" },
    });
    if (!defaultTemplate) throw new Error("No active resume templates found.");

    const publicId = generatePublicId();

    const resume = await prisma.resume_builder.create({
        data: {
            publicId,
            userId,
            templateId: defaultTemplate.id,
            name: `My Resume ${resumeCount + 1}`,
            fullName: parsed.basicInfo?.fullName || "",
            email: parsed.basicInfo?.email || "",
            phone: parsed.basicInfo?.phone || "",
            country: parsed.basicInfo?.country || null,
            state: parsed.basicInfo?.state || null,
            city: parsed.basicInfo?.city || null,
            zipCode: parsed.basicInfo?.zipCode || null,
            linkedin: parsed.basicInfo?.linkedin || null,
            github: parsed.basicInfo?.github || null,
            summary: parsed.summary || null,
        },
    });

    if (parsed.education?.length) {
        await prisma.resume_education.createMany({
            data: parsed.education.map((e) => ({
                resumeId: resume.id,
                school: e.school || "",
                degree: e.degree || "",
                educationLevel: e.educationLevel || null,
                startDate: e.startDate ? new Date(e.startDate) : null,
                endDate: e.endDate ? new Date(e.endDate) : null,
                isCurrent: !!e.isCurrent,
                gpa: e.gpa || null,
            })),
        });
    }

    if (parsed.experience?.length) {
        await prisma.resume_experience.createMany({
            data: parsed.experience.map((e) => ({
                resumeId: resume.id,
                company: e.company || "",
                role: e.role || "",
                location: e.location || null,
                employmentType: e.employmentType || null,
                startDate: e.startDate ? new Date(e.startDate) : null,
                endDate: e.endDate ? new Date(e.endDate) : null,
                isCurrent: !!e.isCurrent,
                description: e.description || null,
            })),
        });
    }

    if (parsed.skills?.length) {
        const uniqueSkills = Array.from(new Set(parsed.skills.map((s) => s.trim()).filter(Boolean)));
        await prisma.resume_skills.createMany({
            data: uniqueSkills.map((name) => ({ resumeId: resume.id, name })),
        });
    }

    return { publicId };
};

export const getResumeLimitAddonsService = async (userId: number) => {
    const [addons, user] = await Promise.all([
        prisma.resume_limit_addon.findMany({
            where: { status: true },
            orderBy: { extraLimit: "asc" },
        }),
        prisma.user.findUnique({
            where: { id: userId },
            select: { extraResumeLimit: true },
        }),
    ]);

    const currentExtra = user?.extraResumeLimit ?? 0;

    return addons.map((addon) => ({
        ...addon,
        status:
            currentExtra === addon.extraLimit
                ? "current"
                : currentExtra > addon.extraLimit
                    ? "included"
                    : "available",
    }));
};
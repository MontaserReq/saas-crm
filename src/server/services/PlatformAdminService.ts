import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '@/lib/db/prisma';
import { hashPassword } from '@/lib/auth/session';
import { isPlatformSuperAdmin } from '@/lib/security/platform';
import { encryptSecret } from '@/lib/integrations/oauth';
import { readSetupState } from '@/lib/onboarding/templates';
import { DEFAULT_MODULES, DEFAULT_CLIENT_TYPES, DEFAULT_LEAD_STATUSES, DEFAULT_TICKET_PRIORITIES } from './OrganizationConfigService';
import type { UserSession } from '@/types';
import type { PlatformResource, PlatformRecord, PlatformSectionData, PlatformStats } from '@/lib/platform/types';
import { organizationInput, userInput, planInput, subscriptionInput, trialActivationInput, integrationInput, supportInput, settingInput, aiResearchSettingsInput } from '@/lib/platform/validation';
import { areKnownPlanFeatureTokens, expandPlanFeatures, parseFeatureOverrides, parsePlanFeatures, sanitizePlanFeatureTokensForPlan } from '@/lib/platform/entitlements';
import { getPlatformDefaults } from './PlatformCatalogService';
import { assertOrganizationUserCapacity } from '@/lib/platform/userCapacity';
import { AI_RESEARCH_ACTIVE_PROVIDER_SETTING_KEY, AI_RESEARCH_CLEARED_SECRET, AI_RESEARCH_PROVIDERS_SETTING_KEY, AI_RESEARCH_SETTING_KEYS, getAiResearchPlatformSettings } from '@/lib/ai/researchSettings';
import { sanitizeErrorMessage } from '@/lib/ai/usage';
import { normalizeManagedIntegrationProvider, type ManagedIntegrationProvider } from '@/lib/integrations/catalog';
import { randomUUID } from 'crypto';
import { getStorageProvider } from '@/lib/storage';

export function requirePlatformAdmin(user: UserSession) {
  if (!isPlatformSuperAdmin(user)) throw new Error('Forbidden');
}
const contains = (value: string) => ({ contains: value, mode: 'insensitive' as const });
const split = (value: string) => [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
function normalizeFeatureOverrideTokens(value: string): string[] {
  const tokens = split(value);
  if (!areKnownPlanFeatureTokens(tokens)) throw new Error('One or more feature overrides are not supported');
  return expandPlanFeatures(tokens).filter(feature => feature !== 'dashboard');
}
const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

async function audit(tx: Prisma.TransactionClient, user: UserSession, resource: string, id: string, operation: string, details: Record<string, unknown> = {}) {
  await tx.auditLog.create({ data: { organizationId: user.organizationId, actorId: user.id, action: `PLATFORM_${operation.toUpperCase()}`, entityType: `Platform:${resource}`, entityId: id, metadata: JSON.stringify({ resource, operation, ...details }) } });
}

export class PlatformAdminService {
  static async listOrganizationMessageTargets(user: UserSession) {
    requirePlatformAdmin(user);
    const organizations = await prisma.organization.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        slug: true,
        language: true,
        createdAt: true,
        platformSubscription: { select: { status: true, plan: { select: { name: true } } } },
        _count: { select: { members: true } },
      },
    });
    return organizations.map((organization) => ({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      language: organization.language,
      createdAt: organization.createdAt.toISOString(),
      members: organization._count.members,
      planName: organization.platformSubscription?.plan.name ?? '',
      subscriptionStatus: organization.platformSubscription?.status ?? '',
    }));
  }

  static async sendOrganizationMessage(user: UserSession, raw: unknown) {
    requirePlatformAdmin(user);
    const input = z.object({
      audience: z.enum(['ALL_ACTIVE', 'SELECTED']),
      organizationIds: z.array(z.string().trim().min(1).max(100)).max(500).default([]),
      title: z.string().trim().min(2).max(120),
      message: z.string().trim().min(2).max(4000),
    }).superRefine((value, ctx) => {
      if (value.audience === 'SELECTED' && value.organizationIds.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['organizationIds'], message: 'Select at least one company' });
      }
    }).parse(raw);

    const organizationWhere = input.audience === 'ALL_ACTIVE'
      ? { isActive: true }
      : { isActive: true, id: { in: [...new Set(input.organizationIds)] } };
    const organizations = await prisma.organization.findMany({
      where: organizationWhere,
      select: {
        id: true,
        name: true,
        members: { where: { status: 'ACTIVE', user: { isActive: true } }, select: { userId: true } },
      },
    });
    if (!organizations.length) throw new Error('No active companies matched this message');

    const broadcastId = randomUUID();
    const notificationData = organizations.flatMap((organization) => organization.members.map((member) => ({
      organizationId: organization.id,
      userId: member.userId,
      type: 'PLATFORM_MESSAGE',
      title: input.title,
      message: input.message,
      entityType: 'PlatformAnnouncement',
      entityId: broadcastId,
      inAppVisible: true,
    })));
    if (!notificationData.length) throw new Error('No active members found in the selected companies');

    await prisma.$transaction(async (tx) => {
      for (let index = 0; index < notificationData.length; index += 500) {
        await tx.notification.createMany({ data: notificationData.slice(index, index + 500) });
      }
      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId || null,
          actorId: user.id,
          action: 'PLATFORM_ORGANIZATION_MESSAGE_SENT',
          entityType: 'PlatformAnnouncement',
          entityId: broadcastId,
          metadata: JSON.stringify({
            audience: input.audience,
            organizationCount: organizations.length,
            recipientCount: notificationData.length,
            title: input.title,
          }),
        },
      });
    }, { maxWait: 10000, timeout: 30000 });

    return { broadcastId, organizationCount: organizations.length, recipientCount: notificationData.length };
  }

  static async getIntegrationPolicies(user: UserSession) {
    requirePlatformAdmin(user);
    const { IntegrationEntitlementService } = await import('./IntegrationEntitlementService');
    return IntegrationEntitlementService.listPolicies(user);
  }

  static async setIntegrationPolicy(user: UserSession, raw: unknown) {
    requirePlatformAdmin(user);
    const input = z.object({
      // Platform catalog plans use stable IDs such as "platform-growth";
      // validate the identifier shape here and verify ownership/existence
      // immediately below instead of assuming Prisma's cuid default.
      planId: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, 'Invalid plan identifier'),
      provider: z.string().trim().transform((value) => normalizeManagedIntegrationProvider(value)),
      enabled: z.boolean(),
    }).superRefine((value, ctx) => {
      if (!value.provider) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['provider'], message: 'Unsupported integration provider' });
    }).parse(raw) as { planId: string; provider: ManagedIntegrationProvider; enabled: boolean };

    return prisma.$transaction(async (tx) => {
      const plan = await tx.platformPlan.findUnique({ where: { id: input.planId }, select: { id: true, name: true, slug: true } });
      if (!plan) throw new Error('Plan not found');
      const current = await tx.platformPlanIntegration.findUnique({ where: { planId_provider: { planId: plan.id, provider: input.provider } }, select: { enabled: true } });
      if (current?.enabled === input.enabled) return { changed: false, enabled: input.enabled };

      await tx.platformPlanIntegration.upsert({
        where: { planId_provider: { planId: plan.id, provider: input.provider } },
        create: { planId: plan.id, provider: input.provider, enabled: input.enabled },
        update: { enabled: input.enabled },
      });

      await tx.auditLog.create({
        data: {
          organizationId: user.organizationId || null,
          actorId: user.id,
          action: 'PLATFORM_INTEGRATION_POLICY_UPDATED',
          entityType: 'PlatformPlanIntegration',
          entityId: `${plan.id}:${input.provider}`,
          metadata: JSON.stringify({ planId: plan.id, planSlug: plan.slug, provider: input.provider, enabled: input.enabled }),
        },
      });

      return { changed: true, enabled: input.enabled };
    }, { maxWait: 10000, timeout: 30000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  static async getAiResearchSettings(user: UserSession) {
    requirePlatformAdmin(user);
    const settings = await getAiResearchPlatformSettings();
    return {
      status: settings.status,
      activeProviderId: settings.activeProviderId,
      featureProviderIds: settings.featureProviderIds,
      fallbackProviderIds: settings.fallbackProviderIds,
      providers: settings.providers.map(({ apiKey, customHeaders, metadata, organizationId, ...provider }) => ({ ...provider, organizationRef: organizationId || '', customHeaderNames: Object.keys(customHeaders || {}), configured: Boolean(apiKey) })),
    };
  }

  static async getAiGatewayUsage(user: UserSession) {
    requirePlatformAdmin(user);
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [aggregate, byProvider] = await Promise.all([
      prisma.aiGatewayUsageLog.aggregate({ where: { createdAt: { gte: since } }, _count: { _all: true }, _sum: { inputTokens: true, outputTokens: true, totalTokens: true, estimatedCostUsd: true }, _avg: { durationMs: true } }),
      prisma.aiGatewayUsageLog.groupBy({ by: ['providerId'], where: { createdAt: { gte: since } }, _count: { _all: true }, _sum: { totalTokens: true, estimatedCostUsd: true }, orderBy: { _count: { providerId: 'desc' } }, take: 10 }),
    ]);
    return {
      since: since.toISOString(),
      totalRequests: aggregate._count._all,
      inputTokens: aggregate._sum.inputTokens || 0,
      outputTokens: aggregate._sum.outputTokens || 0,
      totalTokens: aggregate._sum.totalTokens || 0,
      estimatedCostUsd: aggregate._sum.estimatedCostUsd,
      averageDurationMs: aggregate._avg.durationMs,
      providers: byProvider.map((row) => ({ providerId: row.providerId, requests: row._count._all, totalTokens: row._sum.totalTokens || 0, estimatedCostUsd: row._sum.estimatedCostUsd })),
    };
  }

  static async saveAiResearchSettings(user: UserSession, raw: unknown) {
    requirePlatformAdmin(user);
    const input = aiResearchSettingsInput.parse(raw);
    const existingSettings = await getAiResearchPlatformSettings();
    const existingById = new Map(existingSettings.providers.map(provider => [provider.id, provider]));
    const providers = input.providers.map(provider => {
      const existing = existingById.get(provider.id);
      const apiKey = provider.clearApiKey ? null : provider.apiKey || existing?.apiKey || null;
      let customHeaders = existing?.customHeaders || null;
      if (provider.clearCustomHeaders) customHeaders = null;
      if (provider.customHeadersJson) {
        let parsed: unknown;
        try { parsed = JSON.parse(provider.customHeadersJson); } catch { throw new Error(`Custom headers for "${provider.name}" must be valid JSON`); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Custom headers for "${provider.name}" must be a JSON object`);
        const entries = Object.entries(parsed as Record<string, unknown>);
        if (entries.length > 30 || entries.some(([key, value]) => !/^[A-Za-z0-9-]+$/.test(key) || typeof value !== 'string' || value.length > 1000)) throw new Error(`Custom headers for "${provider.name}" are invalid`);
        customHeaders = Object.fromEntries(entries) as Record<string, string>;
      }
      return {
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        model: provider.model,
        organizationId: provider.organizationRef || undefined,
        timeoutMs: provider.timeoutMs,
        maxOutputTokens: provider.maxOutputTokens,
        temperature: provider.temperature,
        responsePath: provider.responsePath || undefined,
        capabilities: provider.capabilities,
        inputCostPerMillionUsd: provider.inputCostPerMillionUsd,
        outputCostPerMillionUsd: provider.outputCostPerMillionUsd,
        connectionStatus: existing?.connectionStatus || 'UNKNOWN',
        lastTestedAt: existing?.lastTestedAt || null,
        lastError: existing?.lastError || null,
        lastLatencyMs: existing?.lastLatencyMs || null,
        customHeadersEncrypted: customHeaders ? encryptSecret(JSON.stringify(customHeaders)) : AI_RESEARCH_CLEARED_SECRET,
        enabled: provider.enabled,
        apiKeyEncrypted: apiKey ? encryptSecret(apiKey) : AI_RESEARCH_CLEARED_SECRET,
      };
    });

    await prisma.$transaction(async (tx) => {
      const upsert = (key: string, value: string) => tx.platformSetting.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });

      await upsert('ai_research_status', input.status);
      await upsert(AI_RESEARCH_ACTIVE_PROVIDER_SETTING_KEY, input.activeProviderId || '');
      await upsert('ai_feature_providers', JSON.stringify(input.featureProviderIds));
      await upsert('ai_fallback_providers', JSON.stringify(input.fallbackProviderIds));
      await upsert(AI_RESEARCH_PROVIDERS_SETTING_KEY, JSON.stringify(providers));

      await audit(tx, user, 'ai_research', 'global', 'updated', {
        status: input.status,
        activeProviderId: input.activeProviderId,
        featureProviderIds: input.featureProviderIds,
        fallbackProviderIds: input.fallbackProviderIds,
        providerCount: providers.length,
        providerIds: providers.map(provider => provider.id),
      });
    }, { maxWait: 10000, timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return this.getAiResearchSettings(user);
  }

  static async recordAiProviderConnectionTest(user: UserSession, providerId: string, result: { status: 'CONNECTED' | 'ERROR'; latencyMs?: number | null; error?: string | null }) {
    requirePlatformAdmin(user);
    const setting = await prisma.platformSetting.findUnique({ where: { key: AI_RESEARCH_PROVIDERS_SETTING_KEY }, select: { value: true } });
    if (!setting) throw new Error('AI provider settings are not configured.');
    let providers: Array<Record<string, unknown>>;
    try {
      const parsed = JSON.parse(setting.value);
      if (!Array.isArray(parsed)) throw new Error('Invalid provider settings.');
      providers = parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
    } catch {
      throw new Error('Invalid AI provider settings.');
    }
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) throw new Error('Provider not found');
    const testedAt = new Date().toISOString();
    provider.connectionStatus = result.status;
    provider.lastTestedAt = testedAt;
    provider.lastLatencyMs = result.latencyMs ?? null;
    provider.lastError = result.status === 'ERROR' ? sanitizeErrorMessage(result.error) : null;
    await prisma.$transaction(async (tx) => {
      await tx.platformSetting.update({ where: { key: AI_RESEARCH_PROVIDERS_SETTING_KEY }, data: { value: JSON.stringify(providers) } });
      await audit(tx, user, 'ai_research', providerId, 'connection_tested', { status: result.status, latencyMs: result.latencyMs ?? null, hasError: Boolean(result.error) });
    }, { maxWait: 10000, timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { connectionStatus: result.status, lastTestedAt: testedAt, lastLatencyMs: result.latencyMs ?? null, lastError: result.status === 'ERROR' ? sanitizeErrorMessage(result.error) : null };
  }

  static async activateTrial(user: UserSession, raw: unknown) {
    requirePlatformAdmin(user);
    const input = trialActivationInput.parse(raw);
    const now = new Date();
    const trialEndsAt = new Date(now.getTime() + input.durationDays * 24 * 60 * 60 * 1000);

    return prisma.$transaction(async tx => {
      const organization = await tx.organization.findUnique({ where: { id: input.organizationId }, select: { id: true, name: true, isActive: true } });
      if (!organization) throw new Error('Organization not found');
      if (!organization.isActive) throw new Error('Activate the organization before starting a trial');
      await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${input.organizationId} FOR UPDATE`;

      const plan = await tx.platformPlan.findFirst({ where: { id: input.planId, isActive: true }, select: { id: true, name: true, trialEnabled: true } });
      if (!plan) throw new Error('Select an active plan for the trial');
      if (!plan.trialEnabled) throw new Error('Free trials are disabled for this plan');

      const existing = await tx.platformSubscription.findUnique({ where: { organizationId: input.organizationId }, select: { id: true, status: true, endsAt: true } });
      if (existing && ['ACTIVE', 'CANCELLED'].includes(existing.status) && (!existing.endsAt || existing.endsAt > now)) {
        throw new Error('A paid subscription is still active for this organization');
      }
      await tx.planUpgradeRequest.updateMany({
        where: { organizationId: input.organizationId, status: { in: ['PENDING_PAYMENT', 'PAYMENT_CONFIRMED'] } },
        data: { status: 'CANCELLED', reviewedById: user.id, reviewedAt: now, reviewNote: 'Superseded by a platform-granted free trial.' },
      });

      const subscription = await tx.platformSubscription.upsert({
        where: { organizationId: input.organizationId },
        create: {
          organizationId: input.organizationId,
          planId: plan.id,
          status: 'TRIAL',
          billingInterval: 'monthly',
          startsAt: now,
          endsAt: trialEndsAt,
          trialStartedAt: now,
          trialEndsAt,
          notes: `Manual trial activated for ${input.durationDays} day(s) by platform administrator`,
        },
        update: {
          planId: plan.id,
          status: 'TRIAL',
          billingInterval: 'monthly',
          startsAt: now,
          endsAt: trialEndsAt,
          trialStartedAt: now,
          trialEndsAt,
          notes: `Manual trial activated for ${input.durationDays} day(s) by platform administrator`,
        },
      });
      await tx.auditLog.create({ data: { organizationId: organization.id, actorId: user.id, action: 'PLATFORM_TRIAL_ACTIVATED', entityType: 'PlatformSubscription', entityId: subscription.id, metadata: JSON.stringify({ organizationId: organization.id, planId: plan.id, planName: plan.name, durationDays: input.durationDays, startsAt: now.toISOString(), endsAt: trialEndsAt.toISOString(), previousStatus: existing?.status ?? null }) } });
      return { id: subscription.id, endsAt: trialEndsAt.toISOString() };
    }, { maxWait: 10000, timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  static async stats(user: UserSession): Promise<PlatformStats> {
    requirePlatformAdmin(user);
    const [organizations, activeOrganizations, users, activeUsers, integrations, auditEvents, openTickets, supportCases, activeSubscriptions, newOrganizations] = await Promise.all([
      prisma.organization.count(), prisma.organization.count({ where: { isActive: true } }), prisma.user.count(), prisma.user.count({ where: { isActive: true } }),
      prisma.externalIntegration.count(), prisma.auditLog.count(), prisma.ticket.count({ where: { status: { notIn: ['COMPLETED', 'CLOSED'] } } }),
      prisma.platformSupportCase.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }), prisma.platformSubscription.count({ where: { status: { in: ['TRIAL', 'ACTIVE'] } } }),
      prisma.organization.count({ where: { createdAt: { gte: new Date(Date.now() - 30 * 86400000) } } }),
    ]);
    return { organizations, activeOrganizations, users, activeUsers, integrations, auditEvents, openTickets, supportCases, activeSubscriptions, newOrganizations };
  }

  static async list(user: UserSession, resource: PlatformResource, search = '', requestedPage = 1, monitoring = false): Promise<PlatformSectionData> {
    requirePlatformAdmin(user);
    const page = Math.max(1, Math.min(100000, Math.floor(requestedPage) || 1));
    const q = search.trim().slice(0, 100);
    const pageSize = 20;
    let total = 0, records: PlatformRecord[] = [];
    const options = { organizations: [], roles: [], departments: [], plans: [] } as PlatformSectionData['options'];
    const stats = await this.stats(user);
    if (!monitoring) {
      [options.organizations, options.roles, options.departments, options.plans] = await Promise.all([
        prisma.organization.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
        prisma.role.findMany({ where: { name: { not: 'PLATFORM_ADMIN' } }, orderBy: { displayName: 'asc' }, select: { id: true, name: true, displayName: true } }).then(items => items.map(item => ({ id: item.id, name: item.displayName }))),
        prisma.department.findMany({ where: { organizationId: { not: null }, isActive: true }, select: { id: true, name: true, organizationId: true } }).then(items => items.map(item => ({ id: item.id, name: item.name, organizationId: item.organizationId! }))),
        prisma.platformPlan.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
      ]);
      const pagination = { skip: (page - 1) * pageSize, take: pageSize };
      switch (resource) {
        case 'organizations': {
          const where = q ? { OR: [{ name: contains(q) }, { slug: contains(q) }] } : {};
          const [count, rows] = await Promise.all([prisma.organization.count({ where }), prisma.organization.findMany({ where, ...pagination, orderBy: { createdAt: 'desc' }, include: { settings: { select: { onboardingState: true, featureOverrides: true } }, platformSubscription: { select: { plan: { select: { name: true } } } }, _count: { select: { members: true } } } })]);
          total = count; records = rows.map(row => { const overrides = parseFeatureOverrides(row.settings?.featureOverrides); return { id: row.id, name: row.name, slug: row.slug, language: row.language, timezone: row.timezone, currency: row.currency, isActive: row.isActive, members: row._count.members, planName: row.platformSubscription?.plan.name ?? '', featureEnable: overrides.enable.join(', '), featureDisable: overrides.disable.join(', '), createdAt: iso(row.createdAt), onboardingStatus: readSetupState(row.settings?.onboardingState)?.status ?? 'LEGACY' }; }); break;
        }
        case 'users': {
          const where = q ? { OR: [{ name: contains(q) }, { email: contains(q) }] } : {};
          const [count, rows] = await Promise.all([prisma.user.count({ where }), prisma.user.findMany({ where, ...pagination, orderBy: { createdAt: 'desc' }, select: { id: true, name: true, email: true, phone: true, isActive: true, isPlatformAdmin: true, roleId: true, departmentId: true, lastLoginAt: true, role: { select: { name: true, displayName: true } }, organizationMemberships: { where: { status: 'ACTIVE' }, select: { organizationId: true, organization: { select: { name: true } } } } } })]);
          total = count; records = rows.map(row => ({ id: row.id, name: row.name, email: row.email, phone: row.phone, roleId: row.roleId, roleName: row.role.displayName, departmentId: row.departmentId, organizationId: row.organizationMemberships[0]?.organizationId ?? '', organizationName: row.organizationMemberships.map(item => item.organization.name).join(', '), isActive: row.isActive, protected: row.isPlatformAdmin || row.role.name === 'PLATFORM_ADMIN', lastLoginAt: iso(row.lastLoginAt) })); break;
        }
        case 'plans': {
          const where = q ? { OR: [{ name: contains(q) }, { slug: contains(q) }] } : {};
          const [count, rows] = await Promise.all([prisma.platformPlan.count({ where }), prisma.platformPlan.findMany({ where, ...pagination, orderBy: { createdAt: 'asc' }, include: { _count: { select: { subscriptions: true } } } })]);
          total = count; records = rows.map(row => ({ id: row.id, slug: row.slug, name: row.name, descriptionEn: row.descriptionEn, descriptionAr: row.descriptionAr, monthlyPrice: row.monthlyPrice?.toFixed(2) ?? null, annualPrice: row.annualPrice?.toFixed(2) ?? null, currency: row.currency, pricingVersion: row.pricingVersion, catalogRevision: row.catalogRevision, userLimit: row.userLimit, features: sanitizePlanFeatureTokensForPlan(row.slug, parsePlanFeatures(row.features)).join(', '), availability: row.availability, trialEnabled: row.trialEnabled, recommended: row.recommended, isActive: row.isActive, subscriptions: row._count.subscriptions })); break;
        }
        case 'subscriptions': {
          const where = q ? { OR: [{ organization: { name: contains(q) } }, { plan: { name: contains(q) } }, { status: contains(q) }] } : {};
          const [count, rows] = await Promise.all([prisma.platformSubscription.count({ where }), prisma.platformSubscription.findMany({ where, ...pagination, orderBy: { createdAt: 'desc' }, include: { organization: { select: { name: true } }, plan: { select: { name: true } } } })]);
          total = count; records = rows.map(row => ({ id: row.id, organizationId: row.organizationId, organizationName: row.organization.name, planId: row.planId, planName: row.plan.name, status: row.status, billingInterval: row.billingInterval, startsAt: iso(row.startsAt), endsAt: iso(row.endsAt), notes: row.notes })); break;
        }
        case 'integrations': {
          const where = q ? { OR: [{ provider: contains(q) }, { accountEmail: contains(q) }, { organization: { name: contains(q) } }] } : {};
          const [count, rows] = await Promise.all([prisma.externalIntegration.count({ where }), prisma.externalIntegration.findMany({ where, ...pagination, orderBy: { updatedAt: 'desc' }, select: { id: true, organizationId: true, provider: true, accountEmail: true, tokenExpiresAt: true, scopes: true, metadata: true, updatedAt: true, organization: { select: { name: true } } } })]);
          total = count; records = rows.map(row => { const meta = row.provider === 'SMTP' && row.metadata ? JSON.parse(row.metadata) : {}; return { id: row.id, organizationId: row.organizationId, organizationName: row.organization.name, provider: row.provider, accountEmail: row.accountEmail, tokenExpiresAt: iso(row.tokenExpiresAt), scopes: (JSON.parse(row.scopes) as string[]).join(', '), host: typeof meta.host === 'string' ? meta.host : '', port: typeof meta.port === 'number' ? meta.port : 587, useTls: meta.useTls !== false, updatedAt: iso(row.updatedAt) }; }); break;
        }
        case 'support': {
          const where = q ? { OR: [{ subject: contains(q) }, { contactEmail: contains(q) }, { organization: { name: contains(q) } }] } : {};
          const [count, rows] = await Promise.all([prisma.platformSupportCase.count({ where }), prisma.platformSupportCase.findMany({ where, ...pagination, orderBy: { createdAt: 'desc' }, include: { organization: { select: { name: true } } } })]);
          total = count; records = rows.map(row => ({ id: row.id, organizationId: row.organizationId, organizationName: row.organization?.name ?? '', subject: row.subject, description: row.description, contactEmail: row.contactEmail, status: row.status, priority: row.priority, resolution: row.resolution, createdAt: iso(row.createdAt) })); break;
        }
        case 'settings': {
          const where = { AND: [{ key: { notIn: [...AI_RESEARCH_SETTING_KEYS] } }, { NOT: { OR: [{ key: { startsWith: 'ai_research_' } }, { key: { startsWith: 'search_' } }] } }, ...(q ? [{ key: contains(q) }] : [])] };
          const [count, rows] = await Promise.all([prisma.platformSetting.count({ where }), prisma.platformSetting.findMany({ where, ...pagination, orderBy: { key: 'asc' } })]);
          total = count; records = rows.map(row => ({ id: row.id, key: row.key, value: row.value, updatedAt: iso(row.updatedAt) })); break;
        }
      }
    }
    let health: PlatformSectionData['health'] = null;
    if (monitoring) { const start = Date.now(); await prisma.$queryRaw`SELECT 1`; health = { databaseMs: Date.now() - start, googleConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET), microsoftConfigured: Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET) }; }
    return { records, total, page, pageSize, search: q, resource, options, stats, health, defaults: await getPlatformDefaults() };
  }

  static async save(user: UserSession, resource: PlatformResource, id: string | null, input: unknown) {
    requirePlatformAdmin(user);
    return prisma.$transaction(async tx => {
      let recordId: string;
      let auditDetails: Record<string, unknown> = {};
      switch (resource) {
        case 'organizations': {
          const data = organizationInput.parse(input);
          const { featureEnable, featureDisable, ...organizationData } = data;
          const enabledFeatures = normalizeFeatureOverrideTokens(featureEnable);
          const disabledFeatures = normalizeFeatureOverrideTokens(featureDisable);
          const overlap = enabledFeatures.filter(feature => disabledFeatures.includes(feature));
          if (overlap.length) throw new Error('A feature cannot be enabled and disabled for the same company');
          const existing = id ? await tx.organization.findUniqueOrThrow({ where: { id }, select: { slug: true } }) : null;
          if (existing && existing.slug !== data.slug) throw new Error('The company code is immutable after registration');
          if (id === user.organizationId && !data.isActive) throw new Error('Your current platform workspace cannot be suspended');
          const row = id ? await tx.organization.update({ where: { id }, data: organizationData }) : await tx.organization.create({ data: { ...organizationData, settings: { create: { enabledModules: JSON.stringify(DEFAULT_MODULES), clientTypes: JSON.stringify(DEFAULT_CLIENT_TYPES), leadStatuses: JSON.stringify(DEFAULT_LEAD_STATUSES), ticketPriorities: JSON.stringify(DEFAULT_TICKET_PRIORITIES), featureOverrides: JSON.stringify({ enable: enabledFeatures, disable: disabledFeatures }) } } } });
          if (id) await tx.organizationSettings.upsert({ where: { organizationId: id }, create: { organizationId: id, featureOverrides: JSON.stringify({ enable: enabledFeatures, disable: disabledFeatures }) }, update: { featureOverrides: JSON.stringify({ enable: enabledFeatures, disable: disabledFeatures }) } });
          if (id && !data.isActive) { const members = await tx.organizationMember.findMany({ where: { organizationId: id }, select: { userId: true } }); await tx.loginSession.updateMany({ where: { userId: { in: members.map(item => item.userId) }, logoutAt: null }, data: { logoutAt: new Date() } }); }
          recordId = row.id; break;
        }
        case 'users': {
          const data = userInput.parse(input);
          if (data.isActive) await assertOrganizationUserCapacity(tx, data.organizationId, id ? { excludeUserId: id } : undefined);
          const existing = id ? await tx.user.findUniqueOrThrow({ where: { id }, include: { role: true, organizationMemberships: { where: { status: 'ACTIVE' } } } }) : null;
          if (existing?.isPlatformAdmin || existing?.role.name === 'PLATFORM_ADMIN') throw new Error('Platform administrator accounts are protected');
          if (id === user.id) throw new Error('Your current account is protected');
          if (existing && (existing.organizationMemberships.length !== 1 || existing.organizationMemberships[0].organizationId !== data.organizationId)) throw new Error('An existing user cannot be moved to another workspace');
          const role = await tx.role.findUniqueOrThrow({ where: { id: data.roleId } });
          if (role.name === 'PLATFORM_ADMIN') throw new Error('Platform administrator roles cannot be assigned here');
          await tx.organization.findUniqueOrThrow({ where: { id: data.organizationId } });
          let departmentId = data.departmentId;
          if (departmentId) { const department = await tx.department.findFirst({ where: { id: departmentId, organizationId: data.organizationId, isActive: true } }); if (!department) throw new Error('Select a department in this workspace'); }
          else { const department = await tx.department.findFirst({ where: { organizationId: data.organizationId, isActive: true }, orderBy: { createdAt: 'asc' } }); departmentId = department?.id ?? (await tx.department.create({ data: { organizationId: data.organizationId, name: 'Management', code: `PLATFORM_${crypto.randomUUID()}` } })).id; }
          if (!id && !data.password) throw new Error('A password is required for a new user');
          const passwordHash = data.password ? await hashPassword(data.password) : undefined;
          const userData = { name: data.name, email: data.email, phone: data.phone || null, roleId: role.id, departmentId, isActive: data.isActive, ...(passwordHash ? { passwordHash } : {}) };
          const row = id ? await tx.user.update({ where: { id }, data: userData }) : await tx.user.create({ data: { ...userData, passwordHash: passwordHash!, isPlatformAdmin: false } });
          await tx.organizationMember.upsert({ where: { organizationId_userId: { organizationId: data.organizationId, userId: row.id } }, create: { organizationId: data.organizationId, userId: row.id, roleId: role.id, status: 'ACTIVE' }, update: { roleId: role.id } });
          if (id) { if (existing?.roleId !== role.id) await tx.userPermission.deleteMany({ where: { userId: id } }); await tx.loginSession.updateMany({ where: { userId: id, logoutAt: null }, data: { logoutAt: new Date() } }); }
          recordId = row.id; break;
        }
        case 'plans': {
          const parsed = planInput.parse(input);
          const features = split(parsed.features);
          if (!areKnownPlanFeatureTokens(features)) throw new Error('One or more plan features are not supported');
          if (parsed.slug === 'starter' && features.some(feature => feature === 'ai-expanded' || feature === 'ai_research')) throw new Error('Smart Research is available from the Growth plan onward');
          if (parsed.slug !== 'starter' && parsed.trialEnabled) throw new Error('Only the Starter plan can offer a free trial');
          const existing = id ? await tx.platformPlan.findUniqueOrThrow({ where: { id } }) : null;
          if (existing && existing.slug !== parsed.slug) throw new Error('The plan code is immutable after publication');
          const monthlyPrice = parsed.monthlyPrice === null ? null : new Prisma.Decimal(parsed.monthlyPrice);
          const annualPrice = parsed.annualPrice === null ? null : new Prisma.Decimal(parsed.annualPrice);
          const financialChanged = Boolean(existing && (existing.monthlyPrice?.toFixed(2) !== monthlyPrice?.toFixed(2) || existing.annualPrice?.toFixed(2) !== annualPrice?.toFixed(2) || existing.currency !== parsed.currency));
          const serializedFeatures = JSON.stringify(features);
          const catalogChanged = Boolean(existing && (financialChanged || existing.slug !== parsed.slug || existing.name !== parsed.name || existing.descriptionEn !== parsed.descriptionEn || existing.descriptionAr !== parsed.descriptionAr || existing.userLimit !== parsed.userLimit || existing.features !== serializedFeatures || existing.availability !== parsed.availability || existing.trialEnabled !== parsed.trialEnabled || existing.recommended !== parsed.recommended || existing.isActive !== parsed.isActive));
          const data = { ...parsed, monthlyPrice, annualPrice, annualDiscountPercent: null, features: serializedFeatures, ...(existing ? { pricingVersion: financialChanged ? existing.pricingVersion + 1 : existing.pricingVersion, catalogRevision: catalogChanged ? existing.catalogRevision + 1 : existing.catalogRevision } : { pricingVersion: 1, catalogRevision: 1 }) };
          const row = id ? await tx.platformPlan.update({ where: { id }, data }) : await tx.platformPlan.create({ data });
          auditDetails = { pricingChanged: financialChanged, pricingVersion: row.pricingVersion, catalogRevision: row.catalogRevision, currency: row.currency, monthlyPrice: row.monthlyPrice?.toFixed(2) ?? null, annualPrice: row.annualPrice?.toFixed(2) ?? null, trialEnabled: row.trialEnabled };
          recordId = row.id; break;
        }
        case 'subscriptions': {
          const parsed = subscriptionInput.parse(input);
          let data = { ...parsed, startsAt: parsed.startsAt! };
          if (data.status === 'ACTIVE') throw new Error('Use an activation request and confirmed manual payment to activate a subscription');
          if (data.status === 'TRIAL') throw new Error('Trials can only be created atomically during eligible workspace signup');
          await tx.$queryRaw`SELECT "id" FROM "Organization" WHERE "id" = ${data.organizationId} FOR UPDATE`;
          const plan = await tx.platformPlan.findUniqueOrThrow({ where: { id: data.planId } });
          const existing = id ? await tx.platformSubscription.findUniqueOrThrow({ where: { id } }) : null;
          if (existing && existing.organizationId !== data.organizationId) throw new Error('Subscriptions cannot be moved between workspaces');
          if (!plan.isActive && existing?.planId !== data.planId) throw new Error('Select an active plan');
          if (existing?.status === 'CANCELLED' && existing.endsAt && existing.endsAt > new Date() && data.status !== 'CANCELLED') throw new Error('A cancelled paid subscription cannot change before its paid end date');
          if (existing && ['ACTIVE', 'CANCELLED'].includes(existing.status) && data.status === 'CANCELLED') {
            if (!existing.endsAt) throw new Error('A paid end date is required before cancellation');
            data = { ...data, planId: existing.planId, billingInterval: existing.billingInterval === 'annual' ? 'annual' : 'monthly', startsAt: existing.startsAt, endsAt: existing.endsAt };
            auditDetails = { cancellationEffectiveAt: existing.endsAt.toISOString(), retainedPaidAccess: true };
          }
          await tx.planUpgradeRequest.updateMany({ where: { organizationId: data.organizationId, status: { in: ['PENDING_PAYMENT', 'PAYMENT_CONFIRMED'] } }, data: { status: 'CANCELLED', reviewedById: user.id, reviewedAt: new Date(), reviewNote: 'Superseded by a platform subscription update.' } });
          const row = id ? await tx.platformSubscription.update({ where: { id }, data }) : await tx.platformSubscription.create({ data }); recordId = row.id; break;
        }
        case 'integrations': {
          const parsed = integrationInput.parse(input);
          const existing = id ? await tx.externalIntegration.findUniqueOrThrow({ where: { id } }) : null;
          if ((!existing || existing.provider !== parsed.provider || existing.organizationId !== parsed.organizationId) && !parsed.accessToken) throw new Error('Credentials are required for a new connection or provider');
          if (existing && existing.organizationId !== parsed.organizationId) throw new Error('Connections cannot be moved between workspaces');
          const data = { organizationId: parsed.organizationId, provider: parsed.provider, accountEmail: parsed.accountEmail, scopes: JSON.stringify(split(parsed.scopes)), tokenExpiresAt: parsed.tokenExpiresAt, metadata: parsed.provider === 'SMTP' ? JSON.stringify({ host: parsed.host, port: parsed.port, useTls: parsed.useTls }) : null, ...(parsed.accessToken ? { accessTokenEncrypted: encryptSecret(parsed.accessToken) } : {}), ...(parsed.refreshToken ? { refreshTokenEncrypted: encryptSecret(parsed.refreshToken) } : {}) };
          const row = id ? await tx.externalIntegration.update({ where: { id }, data }) : await tx.externalIntegration.create({ data: { ...data, accessTokenEncrypted: encryptSecret(parsed.accessToken) } }); recordId = row.id; break;
        }
        case 'support': {
          const data = supportInput.parse(input);
          const existing = id ? await tx.platformSupportCase.findUniqueOrThrow({ where: { id } }) : null;
          if (existing && (
            existing.organizationId !== data.organizationId ||
            existing.subject !== data.subject ||
            (existing.description ?? '') !== data.description ||
            (existing.contactEmail ?? '') !== data.contactEmail
          )) throw new Error('The original support request is immutable');
          const mutableData = { status: data.status, priority: data.priority, resolution: data.resolution };
          const row = id ? await tx.platformSupportCase.update({ where: { id }, data: mutableData }) : await tx.platformSupportCase.create({ data });
          recordId = row.id;
          auditDetails = { status: data.status, priority: data.priority, replied: Boolean(data.resolution.trim()) };
          break;
        }
        case 'settings': {
          const data = settingInput.parse(input);
          const existing = id ? await tx.platformSetting.findUniqueOrThrow({ where: { id } }) : null;
          if (existing && existing.key !== data.key) throw new Error('Setting keys are immutable');
          if (existing?.key === 'paid_subscription_start_policy' && existing.value !== data.value) throw new Error('The payment-confirmation start policy is fixed');
          const row = id ? await tx.platformSetting.update({ where: { id }, data }) : await tx.platformSetting.create({ data }); recordId = row.id; break;
        }
      }
      await audit(tx, user, resource, recordId, id ? 'updated' : 'created', auditDetails);
      return recordId;
    }, { maxWait: 10000, timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  static async remove(user: UserSession, resource: PlatformResource, id: string) {
    requirePlatformAdmin(user);
    await prisma.$transaction(async tx => {
      switch (resource) {
        case 'organizations':
          if (id === user.organizationId) throw new Error('Your current platform workspace cannot be deleted');
          if (await tx.organizationMember.count({ where: { organizationId: id } })) throw new Error('This workspace has members. Suspend it instead or remove its members first');
          await tx.department.deleteMany({ where: { organizationId: id, users: { none: {} }, tickets: { none: {} }, taskTypes: { none: {} }, managers: { none: {} } } });
          await tx.organization.delete({ where: { id } }); break;
        case 'users': {
          const target = await tx.user.findUniqueOrThrow({ where: { id }, include: { role: true } });
          if (id === user.id || target.isPlatformAdmin || target.role.name === 'PLATFORM_ADMIN') throw new Error('Platform administrator accounts are protected');
          await tx.user.delete({ where: { id } }); break;
        }
        case 'plans': await tx.platformPlan.delete({ where: { id } }); break;
        case 'subscriptions': throw new Error('Subscription history cannot be deleted. Cancel the subscription instead');
        case 'integrations': await tx.externalIntegration.delete({ where: { id } }); break;
        case 'support': await tx.platformSupportCase.delete({ where: { id } }); break;
        case 'settings': await tx.platformSetting.delete({ where: { id } }); break;
      }
      await audit(tx, user, resource, id, 'deleted');
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /**
   * Permanently removes a tenant and its tenant-owned records. This is kept
   * separate from the generic platform CRUD path because deletion is an
   * irreversible, high-risk operation that needs its own authorization flow.
   */
  static async removeOrganization(user: UserSession, id: string) {
    requirePlatformAdmin(user);
    if (id === user.organizationId) throw new Error('Your current platform workspace cannot be deleted');

    const storageCleanup = await prisma.$transaction(async (tx) => {
      const organization = await tx.organization.findUnique({
        where: { id },
        select: { id: true, name: true, logoKey: true, logoProvider: true },
      });
      if (!organization) throw new Error('Company not found');

      const members = await tx.organizationMember.findMany({
        where: { organizationId: id },
        select: { userId: true },
      });
      const memberUserIds = [...new Set(members.map((member) => member.userId))];
      const storageObjects: Array<{ key: string; provider: string }> = [];
      const addStorage = (key: string | null | undefined, provider: string | null | undefined) => {
        if (key) storageObjects.push({ key, provider: provider || 'local' });
      };

      addStorage(organization.logoKey, organization.logoProvider);
      const [schools, clients, attachments, messageAttachments, proposalTemplates, proposals] = await Promise.all([
        tx.school.findMany({ where: { organizationId: id }, select: { logoKey: true, logoProvider: true } }),
        tx.client.findMany({ where: { organizationId: id }, select: { logoKey: true, logoProvider: true } }),
        tx.attachment.findMany({ where: { OR: [{ organizationId: id }, { ticket: { organizationId: id } }, { note: { ticket: { organizationId: id } } }] }, select: { storageKey: true, storageProvider: true } }),
        tx.messageAttachment.findMany({ where: { OR: [{ organizationId: id }, { message: { organizationId: id } }] }, select: { storageKey: true, storageProvider: true } }),
        tx.proposalTemplate.findMany({ where: { organizationId: id }, select: { pdfStorageKey: true, pdfStorageProvider: true } }),
        tx.proposal.findMany({ where: { organizationId: id }, select: { generatedPdfKey: true, generatedPdfProvider: true } }),
      ]);
      schools.forEach((school) => addStorage(school.logoKey, school.logoProvider));
      clients.forEach((client) => addStorage(client.logoKey, client.logoProvider));
      attachments.forEach((attachment) => addStorage(attachment.storageKey, attachment.storageProvider));
      messageAttachments.forEach((attachment) => addStorage(attachment.storageKey, attachment.storageProvider));
      proposalTemplates.forEach((template) => addStorage(template.pdfStorageKey, template.pdfStorageProvider));
      proposals.forEach((proposal) => addStorage(proposal.generatedPdfKey, proposal.generatedPdfProvider));

      // Delete association and child rows before the tenant rows that own them.
      await tx.socialConversationLabel.deleteMany({ where: { conversation: { organizationId: id } } });
      await tx.socialConversationAssignment.deleteMany({ where: { organizationId: id } });
      await tx.socialMessage.deleteMany({ where: { organizationId: id } });
      await tx.socialConversation.deleteMany({ where: { organizationId: id } });
      await tx.socialLabel.deleteMany({ where: { organizationId: id } });
      await tx.socialConnection.deleteMany({ where: { organizationId: id } });

      await tx.mcpOAuthRefreshToken.deleteMany({ where: { organizationId: id } });
      await tx.mcpOAuthAuthorizationCode.deleteMany({ where: { organizationId: id } });
      await tx.mcpAccessToken.deleteMany({ where: { organizationId: id } });

      await tx.customerEmail.deleteMany({ where: { organizationId: id } });
      await tx.externalIntegration.deleteMany({ where: { organizationId: id } });
      await tx.canvaConnection.deleteMany({ where: { organizationId: id } });
      await tx.metaOAuthSession.deleteMany({ where: { organizationId: id } });

      await tx.registrationSubmission.deleteMany({ where: { organizationId: id } });
      await tx.registrationForm.deleteMany({ where: { organizationId: id } });
      await tx.documentPermission.deleteMany({ where: { organizationId: id } });
      await tx.documentVersion.deleteMany({ where: { organizationId: id } });
      await tx.document.deleteMany({ where: { organizationId: id } });
      await tx.workflowExecution.deleteMany({ where: { organizationId: id } });
      await tx.workflow.deleteMany({ where: { organizationId: id } });
      await tx.customFieldValue.deleteMany({ where: { organizationId: id } });
      await tx.customFieldDefinition.deleteMany({ where: { organizationId: id } });

      await tx.leadDiscoveryImport.deleteMany({ where: { organizationId: id } });
      await tx.leadDiscoveryJob.deleteMany({ where: { organizationId: id } });
      await tx.schoolApprovalRequest.deleteMany({ where: { organizationId: id } });
      await tx.ticketApprovalRequest.deleteMany({ where: { organizationId: id } });
      await tx.operationApprovalRequest.deleteMany({ where: { organizationId: id } });
      await tx.roleApprovalRequest.deleteMany({ where: { organizationId: id } });

      await tx.calendarEventAssignee.deleteMany({ where: { event: { organizationId: id } } });
      await tx.calendarEvent.deleteMany({ where: { organizationId: id } });
      await tx.proposal.deleteMany({ where: { organizationId: id } });
      await tx.proposalTemplate.deleteMany({ where: { organizationId: id } });
      await tx.attachment.deleteMany({ where: { organizationId: id } });
      await tx.messageAttachment.deleteMany({ where: { organizationId: id } });
      await tx.notificationDelivery.deleteMany({ where: { notification: { organizationId: id } } });
      await tx.notification.deleteMany({ where: { organizationId: id } });

      await tx.chatParticipant.deleteMany({ where: { conversation: { organizationId: id } } });
      await tx.chatMessage.deleteMany({ where: { conversation: { organizationId: id } } });
      await tx.chatConversation.deleteMany({ where: { organizationId: id } });
      await tx.messageRecipient.deleteMany({ where: { message: { organizationId: id } } });
      await tx.message.deleteMany({ where: { organizationId: id } });
      await tx.messageGroupMember.deleteMany({ where: { group: { organizationId: id } } });
      await tx.messageGroup.deleteMany({ where: { organizationId: id } });

      await tx.activityEvent.deleteMany({ where: { organizationId: id } });
      await tx.todo.deleteMany({ where: { organizationId: id } });
      await tx.auditLog.deleteMany({ where: { organizationId: id } });
      await tx.schoolResearchJob.deleteMany({ where: { organizationId: id } });
      await tx.schoolAssignment.deleteMany({ where: { organizationId: id } });
      await tx.taskTypeMember.deleteMany({ where: { taskType: { organizationId: id } } });
      await tx.ticketAssignee.deleteMany({ where: { ticket: { organizationId: id } } });
      await tx.assignmentHistory.deleteMany({ where: { ticket: { organizationId: id } } });
      await tx.communicationAttempt.deleteMany({ where: { ticket: { organizationId: id } } });
      await tx.meetingDetails.deleteMany({ where: { ticket: { organizationId: id } } });
      await tx.ticket.deleteMany({ where: { organizationId: id } });

      await tx.crmTask.deleteMany({ where: { organizationId: id } });
      await tx.taskType.deleteMany({ where: { organizationId: id } });
      await tx.invoice.deleteMany({ where: { organizationId: id } });
      await tx.dealAssignee.deleteMany({ where: { deal: { organizationId: id } } });
      await tx.deal.deleteMany({ where: { organizationId: id } });
      await tx.pipelineStage.deleteMany({ where: { organizationId: id } });
      await tx.pipeline.deleteMany({ where: { organizationId: id } });
      await tx.leadActivity.deleteMany({ where: { organizationId: id } });
      await tx.contact.deleteMany({ where: { organizationId: id } });
      await tx.lead.deleteMany({ where: { organizationId: id } });
      await tx.client.deleteMany({ where: { organizationId: id } });
      await tx.school.deleteMany({ where: { organizationId: id } });

      await tx.dataImport.deleteMany({ where: { organizationId: id } });
      await tx.aiGatewayUsageLog.deleteMany({ where: { organizationId: id } });
      await tx.searchProviderUsageLog.deleteMany({ where: { organizationId: id } });
      await tx.organizationAiProvider.deleteMany({ where: { organizationId: id } });
      await tx.organizationAiUsagePolicy.deleteMany({ where: { organizationId: id } });
      await tx.platformSupportCase.deleteMany({ where: { organizationId: id } });
      await tx.operationExecution.deleteMany({ where: { organizationId: id } });
      await tx.messageTemplate.deleteMany({ where: { organizationId: id } });
      await tx.userNotificationPreference.deleteMany({ where: { organizationId: id } });
      await tx.organizationInvite.deleteMany({ where: { organizationId: id } });
      await tx.planUpgradeRequest.deleteMany({ where: { organizationId: id } });
      await tx.platformSubscription.deleteMany({ where: { organizationId: id } });

      // Remove memberships first, then only delete user accounts that are not
      // shared with another company. Platform administrator accounts remain.
      await tx.organizationMember.deleteMany({ where: { organizationId: id } });
      for (const userId of memberUserIds) {
        const target = await tx.user.findUnique({ where: { id: userId }, select: { isPlatformAdmin: true, role: { select: { name: true } } } });
        if (!target || target.isPlatformAdmin || target.role?.name === 'PLATFORM_ADMIN') continue;
        const otherMemberships = await tx.organizationMember.count({ where: { userId } });
        if (otherMemberships === 0) await tx.user.delete({ where: { id: userId } });
      }

      await tx.team.deleteMany({ where: { organizationId: id } });
      await tx.department.deleteMany({ where: { organizationId: id } });
      await tx.role.deleteMany({ where: { organizationId: id, users: { none: {} }, organizationMembers: { none: {} }, organizationInvites: { none: {} } } });
      await tx.organizationSettings.deleteMany({ where: { organizationId: id } });
      await tx.organization.delete({ where: { id } });
      await audit(tx, user, 'organizations', id, 'deleted', { companyName: organization.name, permanent: true });

      return { storageObjects };
    }, { maxWait: 10000, timeout: 60000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    const uniqueStorageObjects = [...new Map(storageCleanup.storageObjects.map((item) => [`${item.provider}:${item.key}`, item])).values()];
    const storageFailures: string[] = [];
    await Promise.all(uniqueStorageObjects.map(async ({ key, provider }) => {
      try {
        await getStorageProvider(provider === 's3' ? 's3' : 'local').delete(key);
      } catch {
        storageFailures.push(key);
      }
    }));
    if (storageFailures.length) {
      throw new Error(`Company deleted, but ${storageFailures.length} file(s) could not be removed`);
    }
    return { deletedCompanyId: id, deletedStorageObjects: uniqueStorageObjects.length };
  }
}

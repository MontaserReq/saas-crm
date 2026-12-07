'use server';

import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { revalidatePath } from 'next/cache';
import prisma from '@/lib/db/prisma';
import { requireAuth, verifyPassword } from '@/lib/auth/session';
import { platformResources } from '@/lib/platform/types';
import { assertPlatformResourceMutationAllowed } from '@/lib/platform/access';
import { PlatformAdminService } from '@/server/services/PlatformAdminService';
import { UniversalAiGateway } from '@/lib/ai/gateway';

function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError) return error.issues[0]?.message || 'Invalid form';
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') return 'A record with these details already exists';
    if (error.code === 'P2003') return 'This record is linked to other data. Remove those links first or deactivate it';
    if (error.code === 'P2025') return 'Record not found. Refresh this page';
    if (error.code === 'P2034') return 'The record changed while saving. Please try again';
    return 'Unable to save this record';
  }
  return error instanceof Error && !error.message.includes('prisma') ? error.message : 'Unable to save this record';
}
function refresh() { revalidatePath('/admin', 'layout'); revalidatePath('/admin/platform', 'layout'); revalidatePath('/pricing'); revalidatePath('/'); }

export async function savePlatformRecordAction(resource: string, id: string | null, input: unknown) {
  try {
    const user = await requireAuth();
    const parsedResource = z.enum(platformResources).parse(resource);
    const parsedId = z.string().min(1).max(100).nullable().parse(id);
    assertPlatformResourceMutationAllowed(parsedResource, parsedId ? 'update' : 'create');
    const recordId = await PlatformAdminService.save(user, parsedResource, parsedId, input);
    refresh(); return { success: true as const, id: recordId };
  } catch (error) { return { success: false as const, error: errorMessage(error) }; }
}
export async function deletePlatformRecordAction(resource: string, id: string) {
  try {
    const user = await requireAuth();
    const parsedResource = z.enum(platformResources).parse(resource);
    assertPlatformResourceMutationAllowed(parsedResource, 'delete');
    await PlatformAdminService.remove(user, parsedResource, z.string().min(1).max(100).parse(id));
    refresh(); return { success: true as const };
  } catch (error) { return { success: false as const, error: errorMessage(error) }; }
}

export async function deleteOrganizationAction(id: string, password: string) {
  try {
    const user = await requireAuth();
    const parsedId = z.string().min(1).max(100).parse(id);
    const parsedPassword = z.string().min(1).max(200).parse(password);
    const account = await prisma.user.findUnique({ where: { id: user.id }, select: { passwordHash: true } });
    if (!account || !(await verifyPassword(parsedPassword, account.passwordHash))) {
      return { success: false as const, error: 'Incorrect password' };
    }
    const result = await PlatformAdminService.removeOrganization(user, parsedId);
    refresh();
    return { success: true as const, ...result };
  } catch (error) {
    return { success: false as const, error: errorMessage(error) };
  }
}

export async function saveAiResearchSettingsAction(input: unknown) {
  try {
    const user = await requireAuth();
    const result = await PlatformAdminService.saveAiResearchSettings(user, input);
    refresh();
    return { success: true as const, settings: result };
  } catch (error) {
    return { success: false as const, error: errorMessage(error) };
  }
}

export async function testAiProviderAction(providerId: string) {
  try {
    const user = await requireAuth();
    const settings = await PlatformAdminService.getAiResearchSettings(user);
    if (!settings.providers.some((provider) => provider.id === providerId)) throw new Error('Provider not found');
    try {
      const result = await UniversalAiGateway.generate({ providerId, purpose: 'provider-connection-test', maxOutputTokens: 20, messages: [{ role: 'user', content: 'Reply with exactly READY.' }] });
      const status = await PlatformAdminService.recordAiProviderConnectionTest(user, providerId, { status: 'CONNECTED', latencyMs: result.durationMs });
      return { success: true as const, providerId: result.providerId, model: result.model, durationMs: result.durationMs, ...status };
    } catch (error) {
      const status = await PlatformAdminService.recordAiProviderConnectionTest(user, providerId, { status: 'ERROR', error: errorMessage(error) }).catch(() => null);
      return { success: false as const, error: errorMessage(error), ...status };
    }
  } catch (error) { return { success: false as const, error: errorMessage(error) }; }
}

export async function discoverAiProviderModelsAction(providerId: string) {
  try {
    const user = await requireAuth();
    const settings = await PlatformAdminService.getAiResearchSettings(user);
    if (!settings.providers.some((provider) => provider.id === providerId)) throw new Error('Provider not found');
    const models = await UniversalAiGateway.listModels(providerId);
    return { success: true as const, providerId, models };
  } catch (error) { return { success: false as const, error: errorMessage(error) }; }
}

export async function activateOrganizationTrialAction(input: unknown) {
  try {
    const user = await requireAuth();
    const result = await PlatformAdminService.activateTrial(user, input);
    refresh();
    if (typeof input === 'object' && input !== null && 'organizationId' in input && typeof input.organizationId === 'string') {
      revalidatePath(`/admin/platform/organizations/${input.organizationId}`);
    }
    return { success: true as const, ...result };
  } catch (error) {
    return { success: false as const, error: errorMessage(error) };
  }
}

export async function setIntegrationPolicyAction(input: unknown) {
  try {
    const user = await requireAuth();
    const result = await PlatformAdminService.setIntegrationPolicy(user, input);
    refresh();
    return { success: true as const, ...result };
  } catch (error) {
    return { success: false as const, error: errorMessage(error) };
  }
}

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

const authState = vi.hoisted(() => ({ current: null as any }));

vi.mock('@/lib/auth/session', () => ({
  requireAuth: vi.fn(async () => authState.current),
  verifyPassword: vi.fn((password: string, hash: string) => bcrypt.compare(password, hash)),
  hashPassword: vi.fn(async (password: string) => bcrypt.hash(password, 4)),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import prisma from '@/lib/db/prisma';
import { deleteOrganizationAction } from '@/server/actions/platform';
import { getStorageProvider } from '@/lib/storage';

const run = process.env.RUN_PLATFORM_ORG_DELETE_DB === '1';

describe.skipIf(!run)('platform company permanent deletion', () => {
  const suffix = crypto.randomUUID();
  const password = 'delete-test-password';
  let target: any;
  let survivor: any;
  let targetDepartment: any;
  let survivorDepartment: any;
  let memberRole: any;
  let targetRole: any;
  let targetUser: any;
  let sharedUser: any;
  let platformRole: any;
  let platformUser: any;
  let uploadedKey = '';

  beforeAll(async () => {
    const databaseUrl = new URL(process.env.DATABASE_URL!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(databaseUrl.hostname)) throw new Error('Integration tests require a local PostgreSQL database');
    await prisma.$connect();
    const passwordHash = await bcrypt.hash(password, 4);
    target = await prisma.organization.create({ data: { id: `delete-target-${suffix}`, name: 'Delete Target Company', slug: `delete-target-${suffix}` } });
    survivor = await prisma.organization.create({ data: { id: `delete-survivor-${suffix}`, name: 'Survivor Company', slug: `delete-survivor-${suffix}` } });
    targetDepartment = await prisma.department.create({ data: { organizationId: target.id, name: 'Target Department', code: `DELETE_TARGET_${suffix}` } });
    survivorDepartment = await prisma.department.create({ data: { organizationId: survivor.id, name: 'Survivor Department', code: `DELETE_SURVIVOR_${suffix}` } });
    memberRole = await prisma.role.create({ data: { name: `DELETE_MEMBER_${suffix}`, displayName: 'Delete test member' } });
    targetRole = await prisma.role.create({ data: { name: `DELETE_CUSTOM_${suffix}`, displayName: 'Delete target custom role', organizationId: target.id } });
    platformRole = await prisma.role.findUnique({ where: { name: 'PLATFORM_ADMIN' } });
    if (!platformRole) platformRole = await prisma.role.create({ data: { name: 'PLATFORM_ADMIN', displayName: 'Platform administrator', isSystem: true } });
    targetUser = await prisma.user.create({ data: { name: 'Delete Target User', email: `delete-target-${suffix}@example.test`, passwordHash, roleId: memberRole.id, departmentId: targetDepartment.id } });
    sharedUser = await prisma.user.create({ data: { name: 'Shared User', email: `delete-shared-${suffix}@example.test`, passwordHash, roleId: memberRole.id, departmentId: survivorDepartment.id } });
    platformUser = await prisma.user.create({ data: { name: 'Delete Platform Admin', email: `delete-platform-${suffix}@example.test`, passwordHash, roleId: platformRole.id, departmentId: survivorDepartment.id, isPlatformAdmin: true } });
    await prisma.organizationMember.createMany({ data: [
      { organizationId: target.id, userId: targetUser.id, roleId: targetRole.id, status: 'ACTIVE' },
      { organizationId: target.id, userId: sharedUser.id, roleId: targetRole.id, status: 'ACTIVE' },
      { organizationId: survivor.id, userId: sharedUser.id, roleId: memberRole.id, status: 'ACTIVE' },
      { organizationId: survivor.id, userId: platformUser.id, roleId: platformRole.id, status: 'ACTIVE' },
    ] });
    await prisma.organizationSettings.create({ data: { organizationId: target.id, enabledModules: '[]' } });

    const client = await prisma.client.create({ data: { organizationId: target.id, name: 'Target Client', createdById: targetUser.id } });
    const lead = await prisma.lead.create({ data: { organizationId: target.id, name: 'Target Lead', clientId: client.id } });
    await prisma.contact.create({ data: { organizationId: target.id, firstName: 'Target Contact', clientId: client.id } });
    const pipeline = await prisma.pipeline.create({ data: { organizationId: target.id, name: 'Target Pipeline' } });
    await prisma.pipelineStage.create({ data: { organizationId: target.id, pipelineId: pipeline.id, name: 'Target Stage', order: 1 } });
    const definition = await prisma.customFieldDefinition.create({ data: { organizationId: target.id, entityType: 'CLIENT', key: 'target_field', label: 'Target field', fieldType: 'TEXT' } });
    await prisma.customFieldValue.create({ data: { organizationId: target.id, fieldDefinitionId: definition.id, entityType: 'CLIENT', entityId: client.id, valueText: 'remove me' } });
    const document = await prisma.document.create({ data: { organizationId: target.id, title: 'Target document', createdById: targetUser.id } });
    await prisma.documentVersion.create({ data: { organizationId: target.id, documentId: document.id, title: 'v1', content: '{}', createdById: targetUser.id } });
    await prisma.messageTemplate.create({ data: { organizationId: target.id, code: `DELETE_${suffix}`, title: 'Target', titleAr: 'هدف', subject: 'Target', subjectAr: 'هدف', content: 'Target', contentAr: 'هدف' } });
    const storage = getStorageProvider('local');
    const upload = await storage.upload(Buffer.from('delete-me'), 'target.txt', 'text/plain', { keyPrefix: 'delete-tests' });
    uploadedKey = upload.storageKey;
    await prisma.attachment.create({ data: { organizationId: target.id, storageKey: upload.storageKey, storageProvider: 'local', originalName: upload.originalName, mimeType: upload.mimeType, size: upload.size, uploadedById: targetUser.id } });
    await prisma.auditLog.create({ data: { organizationId: target.id, actorId: targetUser.id, action: 'DELETE_TEST', entityType: 'Test', entityId: lead.id } });

    authState.current = {
      id: platformUser.id,
      name: platformUser.name,
      email: platformUser.email,
      role: 'PLATFORM_ADMIN',
      isPlatformAdmin: true,
      roleDisplayName: 'Platform administrator',
      departmentId: survivorDepartment.id,
      departmentName: survivorDepartment.name,
      organizationId: survivor.id,
      permissions: [],
      sessionId: `delete-session-${suffix}`,
    };
  });

  afterAll(async () => {
    await prisma.organizationMember.deleteMany({ where: { organizationId: { in: [target?.id, survivor?.id].filter(Boolean) } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: [targetUser?.id, sharedUser?.id, platformUser?.id].filter(Boolean) } } }).catch(() => undefined);
    await prisma.department.deleteMany({ where: { id: { in: [targetDepartment?.id, survivorDepartment?.id].filter(Boolean) } } }).catch(() => undefined);
    await prisma.organization.deleteMany({ where: { id: { in: [target?.id, survivor?.id].filter(Boolean) } } }).catch(() => undefined);
    await prisma.role.deleteMany({ where: { id: { in: [targetRole?.id, memberRole?.id, platformRole?.id].filter(Boolean) }, users: { none: {} }, organizationMembers: { none: {} } } }).catch(() => undefined);
    if (uploadedKey) await getStorageProvider('local').delete(uploadedKey).catch(() => false);
    await prisma.$disconnect();
  });

  it('requires the current platform admin password and preserves shared accounts', async () => {
    const rejected = await deleteOrganizationAction(target.id, 'wrong-password');
    expect(rejected.success).toBe(false);
    expect(await prisma.organization.findUnique({ where: { id: target.id } })).not.toBeNull();

    const deleted = await deleteOrganizationAction(target.id, password);
    expect(deleted.success).toBe(true);
    expect(await prisma.organization.findUnique({ where: { id: target.id } })).toBeNull();
    expect(await prisma.client.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.lead.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.customFieldDefinition.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.document.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.messageTemplate.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.organizationMember.findFirst({ where: { organizationId: target.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: targetUser.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: sharedUser.id } })).not.toBeNull();
    expect(await prisma.organization.findUnique({ where: { id: survivor.id } })).not.toBeNull();
    expect(await getStorageProvider('local').exists(uploadedKey)).toBe(false);
  });
});

// Staff & role administration — FR-IAM-004/005/007 (SUPER_ADMIN only).
// Closes the last administrative CRUD gap: create staff, assign roles from the
// Role catalogue, activate/suspend users, reset passwords, revoke sessions.
import { NextRequest } from "next/server";
import { requireUser, handle, ok, ApiError } from "@/lib/api";
import { isSuperAdmin } from "@/lib/rbac";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";
import { hashPassword } from "@/lib/auth";
import { assertAnotherActiveSuperAdmin } from "@/lib/staff-admin-policy";

const ROLE_CODES = ["SUPER_ADMIN", "ISP_ADMIN", "FINANCE_MANAGER", "NETWORK_ADMIN", "MARKETING_MANAGER", "SUPPORT_MANAGER", "SUPPORT_AGENT", "AGENT_MANAGER", "AGENT", "AUDITOR"];

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (!isSuperAdmin(user.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const users = await db.user.findMany({
      orderBy: [{ roleCode: "asc" }, { name: "asc" }],
      include: { agent: { select: { code: true, businessName: true } }, sessions: { where: { revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } } },
    });
    const roles = await db.role.findMany({ orderBy: { code: "asc" } });
    return ok({
      users: users.map((u) => ({
        id: u.id, name: u.name, email: u.email, roleCode: u.roleCode, status: u.status,
        phone: u.phone, agent: u.agent?.code ?? null,
        activeSessions: u.sessions.length, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
      })),
      roles: roles.map((r) => ({ code: r.code, name: r.name, isSystem: r.isSystem })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (!isSuperAdmin(user.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("VALIDATION", "A JSON object is required");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const roleCode = typeof body.roleCode === "string" ? body.roleCode : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (name.length < 2 || name.length > 120 || !email || !roleCode || !password) {
      throw new ApiError("VALIDATION", "A valid name, email, roleCode and password are required");
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new ApiError("VALIDATION", "email must be a valid email address");
    }
    if (!ROLE_CODES.includes(roleCode)) throw new ApiError("VALIDATION", `Unknown role '${roleCode}'`);
    if (password.length < 8 || password.length > 128) throw new ApiError("VALIDATION", "Password must be between 8 and 128 characters");
    const phone = body.phone === undefined || body.phone === null ? null : String(body.phone).trim();
    if (phone && (phone.length > 30 || !/^[+0-9().\\-\\s]+$/.test(phone))) {
      throw new ApiError("VALIDATION", "phone contains unsupported characters or exceeds 30 characters");
    }
    const exists = await db.user.findUnique({ where: { email } });
    if (exists) throw new ApiError("EMAIL_TAKEN", "A staff user with that email already exists");

    let agentId: string | null = null;
    if (body.agentCode) {
      const agent = await db.agent.findUnique({ where: { code: String(body.agentCode) } });
      if (!agent) throw new ApiError("AGENT_NOT_FOUND", "Agent code not found", 404);
      if (roleCode !== "AGENT") throw new ApiError("VALIDATION", "agentCode applies only to role AGENT");
      if (agent.status !== "ACTIVE") throw new ApiError("AGENT_INACTIVE", "An AGENT user must be linked to an ACTIVE agency", 409);
      agentId = agent.id;
    }
    if (roleCode === "AGENT" && !agentId) {
      throw new ApiError("VALIDATION", "An AGENT user must be linked to an ACTIVE agency");
    }
    const passwordHash = await hashPassword(password);
    const created = await db.$transaction(async (tx) => {
      if (roleCode === "AGENT") {
        const linkedAgent = agentId
          ? await tx.agent.findUnique({ where: { id: agentId }, select: { status: true } })
          : null;
        if (!linkedAgent || linkedAgent.status !== "ACTIVE") {
          throw new ApiError("AGENT_INACTIVE", "An AGENT user must be linked to an ACTIVE agency", 409);
        }
      }
      const createdUser = await tx.user.create({
        data: {
          name, email, roleCode,
          passwordHash,
          phone,
          agentId,
          status: "ACTIVE",
        },
      });
      await auditInTx(tx, {
        actor: user, action: "STAFF_CREATE", entityType: "User", entityId: createdUser.id,
        after: { email, roleCode, agentId, status: "ACTIVE" },
      });
      return createdUser;
    }, { isolationLevel: "Serializable" }).catch((error) => {
      if ((error as { code?: string })?.code === "P2002") {
        throw new ApiError("EMAIL_TAKEN", "A staff user with that email already exists", 409);
      }
      throw error;
    });
    return ok({ id: created.id, email: created.email, roleCode: created.roleCode }, 201);
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (!isSuperAdmin(user.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("VALIDATION", "A JSON object is required");
    const target = await db.user.findUnique({ where: { id: String(body.userId ?? "") } });
    if (!target) throw new ApiError("NOT_FOUND", "Staff user not found", 404);
    // The target lookup above is only an early 404 check. Re-read inside the
    // mutation transaction so concurrent administrator changes cannot rely on
    // a stale role/status snapshot.
    const data: Record<string, unknown> = {};
    let action = "STAFF_UPDATE";
    let revokeSessions = false;
    if (body.name !== undefined) {
      if (typeof body.name !== "string") throw new ApiError("VALIDATION", "name must be text");
      const name = body.name.trim();
      if (name.length < 2 || name.length > 120) throw new ApiError("VALIDATION", "name must be between 2 and 120 characters");
      data.name = name;
    }
    if (body.email !== undefined) {
      if (typeof body.email !== "string") throw new ApiError("VALIDATION", "email must be text");
      const email = body.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        throw new ApiError("VALIDATION", "email must be a valid email address");
      }
      if (email !== target.email) {
        const duplicate = await db.user.findUnique({ where: { email }, select: { id: true } });
        if (duplicate && duplicate.id !== target.id) throw new ApiError("EMAIL_TAKEN", "A staff user with that email already exists", 409);
        data.email = email;
        revokeSessions = true;
        action = "STAFF_EMAIL_UPDATE";
      }
    }
    if (body.phone !== undefined) {
      if (body.phone !== null && typeof body.phone !== "string") throw new ApiError("VALIDATION", "phone must be text");
      const phone = body.phone === null ? null : body.phone.trim();
      if (phone && (phone.length > 30 || !/^[+0-9().\\-\\s]+$/.test(phone))) {
        throw new ApiError("VALIDATION", "phone contains unsupported characters or exceeds 30 characters");
      }
      data.phone = phone || null;
    }
    let resultingRoleCode = target.roleCode;
    let resultingAgentId = target.agentId;
    if (body.roleCode) {
      if (!ROLE_CODES.includes(String(body.roleCode))) throw new ApiError("VALIDATION", `Unknown role '${body.roleCode}'`);
      data.roleCode = String(body.roleCode);
      resultingRoleCode = String(body.roleCode);
      action = "STAFF_ROLE_SET";
      // Role changes invalidate the old permission space in the same transaction.
      revokeSessions = true;
      if (resultingRoleCode !== "AGENT" && body.agentCode === undefined) {
        data.agentId = null;
        resultingAgentId = null;
      }
    }
    if (body.agentCode !== undefined) {
      if (body.agentCode) {
        const agent = await db.agent.findUnique({ where: { code: String(body.agentCode) } });
        if (!agent) throw new ApiError("AGENT_NOT_FOUND", "Agent code not found", 404);
        if (agent.status !== "ACTIVE" && resultingRoleCode === "AGENT") {
          throw new ApiError("AGENT_INACTIVE", "An AGENT user must be linked to an ACTIVE agency", 409);
        }
        data.agentId = agent.id;
        resultingAgentId = agent.id;
      } else {
        data.agentId = null;
        resultingAgentId = null;
      }
      if (resultingRoleCode !== "AGENT" && body.agentCode) {
        throw new ApiError("VALIDATION", "agentCode applies only to role AGENT");
      }
      revokeSessions = true;
    }
    const validateAgentAssignment =
      resultingRoleCode === "AGENT" &&
      (body.roleCode !== undefined || body.agentCode !== undefined);
    if (validateAgentAssignment) {
      if (!resultingAgentId) {
        throw new ApiError("VALIDATION", "An AGENT user must be linked to an ACTIVE agency");
      }
      const linkedAgent = await db.agent.findUnique({ where: { id: resultingAgentId }, select: { status: true } });
      if (!linkedAgent || linkedAgent.status !== "ACTIVE") {
        throw new ApiError("AGENT_INACTIVE", "An AGENT user must be linked to an ACTIVE agency", 409);
      }
    }
    if (body.status) {
      if (!["ACTIVE", "SUSPENDED", "DEACTIVATED"].includes(String(body.status))) {
        throw new ApiError("VALIDATION", "status must be ACTIVE, SUSPENDED or DEACTIVATED");
      }
      data.status = String(body.status);
      action = body.status === "SUSPENDED" ? "STAFF_SUSPEND" : body.status === "DEACTIVATED" ? "STAFF_DEACTIVATE" : "STAFF_ACTIVATE";
      if (body.status !== "ACTIVE") revokeSessions = true;
    }
    if (body.newPassword) {
      if (typeof body.newPassword !== "string" || body.newPassword.length < 8 || body.newPassword.length > 128) {
        throw new ApiError("VALIDATION", "Password must be between 8 and 128 characters");
      }
      data.passwordHash = await hashPassword(String(body.newPassword));
      action = "STAFF_PASSWORD_RESET";
      revokeSessions = true;
    }
    if (Object.keys(data).length === 0) throw new ApiError("VALIDATION", "Nothing to update — supply roleCode, agentCode, status or newPassword");
    // Identity mutation and session revocation must commit atomically. Updating
    // the parent User row first serializes with createSession's password-hash
    // compare-and-swap: a racing login either fails on the new hash or commits
    // first and is included in this revocation sweep.
    try {
      await db.$transaction(async (tx) => {
      const currentTarget = await tx.user.findUnique({ where: { id: target.id }, select: { id: true, name: true, email: true, phone: true, roleCode: true, status: true, agentId: true } });
      if (!currentTarget) throw new ApiError("NOT_FOUND", "Staff user not found", 404);
      if (currentTarget.id === user.userId && data.status !== undefined && data.status !== "ACTIVE") {
        throw new ApiError("VALIDATION", "You cannot suspend or deactivate your own account");
      }
      if (currentTarget.id === user.userId && data.roleCode !== undefined && data.roleCode !== currentTarget.roleCode) {
        throw new ApiError("VALIDATION", "You cannot change your own role");
      }
      const effectiveRoleCode = typeof data.roleCode === "string" ? data.roleCode : currentTarget.roleCode;
      const effectiveAgentId = Object.prototype.hasOwnProperty.call(data, "agentId")
        ? (typeof data.agentId === "string" ? data.agentId : null)
        : currentTarget.agentId;
      const agentAssignmentChanged =
        effectiveRoleCode === "AGENT" &&
        (data.roleCode === "AGENT" || Object.prototype.hasOwnProperty.call(data, "agentId"));
      if (agentAssignmentChanged) {
        if (!effectiveAgentId) {
          throw new ApiError("VALIDATION", "An AGENT user must be linked to an ACTIVE agency");
        }
        const linkedAgent = await tx.agent.findUnique({ where: { id: effectiveAgentId }, select: { status: true } });
        if (!linkedAgent || linkedAgent.status !== "ACTIVE") {
          throw new ApiError("AGENT_INACTIVE", "An AGENT user must be linked to an ACTIVE agency", 409);
        }
      }
      // Serializable isolation protects the global invariant against two
      // administrators concurrently demoting/suspending different last admins.
      const demoteFromSuper = data.roleCode !== undefined && currentTarget.roleCode === "SUPER_ADMIN" && data.roleCode !== "SUPER_ADMIN";
      const deactivateSuper = data.status !== undefined && data.status !== "ACTIVE" && currentTarget.roleCode === "SUPER_ADMIN";
      if (demoteFromSuper || deactivateSuper) {
        await assertAnotherActiveSuperAdmin(tx, currentTarget.id);
      }
      await tx.user.update({ where: { id: currentTarget.id }, data });
      if (revokeSessions) {
        await tx.userSession.updateMany({
          where: { userId: currentTarget.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await auditInTx(tx, {
        actor: user,
        action,
        entityType: "User",
        entityId: currentTarget.id,
        before: { name: currentTarget.name, email: currentTarget.email, phone: currentTarget.phone, roleCode: currentTarget.roleCode, status: currentTarget.status },
        after: { ...data, passwordHash: data.passwordHash ? "«rotated»" : undefined },
      });
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if ((error as { code?: string })?.code === "P2034") {
        throw new ApiError("CONFLICT", "Another staff update happened concurrently. Reload the account and retry.", 409);
      }
      if ((error as { code?: string })?.code === "P2002") {
        throw new ApiError("EMAIL_TAKEN", "A staff user with that email already exists", 409);
      }
      throw error;
    }
    return ok({ id: target.id, action });
  });
}


/** Soft-delete only: preserve identity and audit history, revoke every session. */
export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const actor = await requireUser(req);
    if (!isSuperAdmin(actor.role)) throw new ApiError("FORBIDDEN", "Staff administration requires SUPER_ADMIN", 403);
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new ApiError("VALIDATION", "user id is required");
    const target = await db.user.findUnique({ where: { id } });
    if (!target) throw new ApiError("NOT_FOUND", "Staff user not found", 404);
    if (target.id === actor.userId) throw new ApiError("VALIDATION", "You cannot deactivate your own account");
    try {
      await db.$transaction(async (tx) => {
        const current = await tx.user.findUnique({ where: { id }, select: { id: true, roleCode: true, status: true } });
        if (!current) throw new ApiError("NOT_FOUND", "Staff user not found", 404);
        if (current.roleCode === "SUPER_ADMIN" && current.status === "ACTIVE") {
          await assertAnotherActiveSuperAdmin(tx, current.id);
        }
        await tx.user.update({ where: { id }, data: { status: "DEACTIVATED" } });
        await tx.userSession.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
        await auditInTx(tx, {
          actor,
          action: "STAFF_DEACTIVATE",
          entityType: "User",
          entityId: id,
          before: { roleCode: current.roleCode, status: current.status },
          after: { status: "DEACTIVATED", sessionsRevoked: true },
        });
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if ((error as { code?: string })?.code === "P2034") {
        throw new ApiError("CONFLICT", "Another staff update happened concurrently. Reload and retry.", 409);
      }
      throw error;
    }
    return ok({ id, status: "DEACTIVATED" });
  });
}

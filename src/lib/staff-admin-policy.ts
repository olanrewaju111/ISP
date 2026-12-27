import type { Prisma } from "@/lib/prisma-client";
import { ApiError } from "@/lib/api";

/**
 * Must be called inside the caller's Serializable transaction after reading
 * the target row. The predicate read is protected against concurrent removal
 * of the final active SUPER_ADMIN by PostgreSQL serializable isolation.
 */
export async function assertAnotherActiveSuperAdmin(
  tx: Prisma.TransactionClient,
  targetUserId: string,
): Promise<void> {
  const remaining = await tx.user.count({
    where: { roleCode: "SUPER_ADMIN", status: "ACTIVE", id: { not: targetUserId } },
  });
  if (remaining === 0) {
    throw new ApiError("VALIDATION", "At least one ACTIVE SUPER_ADMIN must remain — promote another admin first");
  }
}

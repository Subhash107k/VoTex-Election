import type { Request, Response, NextFunction } from "express";
import type { ZodSchema } from "zod";

export function validateZodBody(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues,
      });
    }
    req.body = parsed.data;
    return next();
  };
}

/** S3 client used for I/O (API and worker inside Compose → `S3_ENDPOINT`). */
export const S3_INTERNAL_CLIENT = Symbol('S3_INTERNAL_CLIENT');
/** S3 client used only to sign URLs handed to browsers (`S3_PUBLIC_ENDPOINT`). */
export const S3_PUBLIC_CLIENT = Symbol('S3_PUBLIC_CLIENT');

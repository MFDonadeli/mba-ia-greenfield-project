import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';

export class InitiateUploadDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  /** The `video/` prefix is a domain rule (415), checked by the service. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(127)
  mime_type: string;

  /** Upper bound (`UPLOAD_MAX_BYTES`) is a domain rule (400 UPLOAD_TOO_LARGE). */
  @IsInt()
  @Min(1)
  size_bytes: number;
}

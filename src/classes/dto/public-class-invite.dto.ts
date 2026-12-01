import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export class AcceptClassInviteDto {
  @ApiProperty({ example: 'Kasun Perera' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: '0771234567' })
  @IsString()
  @MinLength(9)
  @MaxLength(20)
  mobileNumber!: string;

  @ApiProperty({ example: 'kasun@example.com' })
  @IsEmail()
  @MaxLength(255)
  email!: string;
}

export class CompleteInviteSetupDto {
  @ApiProperty({ example: 'kasun@example.com' })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty({ example: '123456' })
  @IsString()
  @MinLength(4)
  @MaxLength(16)
  otp!: string;

  @ApiPropertyOptional({
    example: 'StrongPass123!',
    description: 'Required for new accounts without a password yet',
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  newPassword?: string;
}

export class ResendInviteOtpDto {
  @ApiProperty({ example: 'kasun@example.com' })
  @IsEmail()
  @MaxLength(255)
  email!: string;
}

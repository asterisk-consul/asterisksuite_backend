import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { TaskSalesStage } from '@/generated/prisma/enums';
import { TaskBoardQueryDto } from './task.dto';

export const TASK_SALES_STAGE_LABELS: Record<TaskSalesStage, string> = {
  NEW: 'Sin clasificar',
  CONTACT: 'Contacto',
  PROPOSAL: 'Propuesta',
  NEGOTIATION: 'Negociación',
  WON: 'Ganada',
  LOST: 'Perdida',
};

export class TaskSalesPipelineQueryDto extends TaskBoardQueryDto {
  @IsOptional()
  @IsEnum(TaskSalesStage)
  stage?: TaskSalesStage;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000)
  page?: number;
}

export class TaskSalesCandidatesQueryDto {
  @IsString()
  @MaxLength(160)
  search!: string;
}

export class UpdateTaskSalesStageDto {
  @ValidateIf((_, value) => value !== null)
  @IsEnum(TaskSalesStage)
  stage!: TaskSalesStage | null;
}

import { IntersectionType } from '@nestjs/mapped-types';
import { TaskSalesStage } from '@/generated/prisma/enums';
import { Type } from 'class-transformer';
import { IsArray, ArrayMaxSize, ArrayMinSize, ArrayUnique, IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

export enum TaskPriorityDto {
  LOW = 'LOW',
  NORMAL = 'NORMAL',
  HIGH = 'HIGH',
  URGENT = 'URGENT',
}

export enum TaskMemberRoleDto {
  COLLABORATOR = 'COLLABORATOR',
  REVIEWER = 'REVIEWER',
  OBSERVER = 'OBSERVER',
}

export class TaskMemberInputDto {
  @IsUUID()
  user_id!: string;

  @IsEnum(TaskMemberRoleDto)
  role!: TaskMemberRoleDto;
}

export class TaskBoardMemberInputDto {
  @IsUUID()
  user_id!: string;

  @IsIn(['MANAGER', 'MEMBER'])
  role!: 'MANAGER' | 'MEMBER';
}

export class UpdateTaskBoardMembersDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique((item: TaskBoardMemberInputDto) => item.user_id)
  @ValidateNested({ each: true })
  @Type(() => TaskBoardMemberInputDto)
  members!: TaskBoardMemberInputDto[];
}

export class TaskWorkLogInputDto {
  @IsInt()
  @Min(1)
  @Max(525600)
  minutes!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(525600)
  remaining_minutes?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class CreateTaskBoardDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9]{1,8}$/)
  task_key_prefix?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsUUID()
  party_id?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(80, { each: true })
  columns?: string[];

  @IsOptional()
  @IsBoolean()
  require_work_log_on_transition?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_task_timer?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8)
  task_timer_max_hours?: number;
}

export class UpdateTaskBoardColumnDto {
  @IsOptional()
  @IsUUID()
  id?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;
}

export class UpdateTaskBoardDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @IsOptional()
  @IsUUID()
  party_id?: string | null;

  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(50)
  @ArrayUnique((column: UpdateTaskBoardColumnDto) => column.id ?? column.name.trim().toLocaleLowerCase('es'))
  @ValidateNested({ each: true })
  @Type(() => UpdateTaskBoardColumnDto)
  columns!: UpdateTaskBoardColumnDto[];
}

export class CreateTaskDto {
  @IsOptional()
  @IsEnum(TaskSalesStage)
  sales_stage?: TaskSalesStage;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(525600)
  remaining_minutes?: number | null;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(50000)
  description?: string;

  @IsUUID()
  column_id!: string;

  @IsOptional()
  @IsUUID()
  party_id?: string | null;

  @IsOptional()
  @IsUUID()
  category_id?: string | null;

  @IsOptional()
  @IsUUID()
  assigned_to?: string | null;

  @IsOptional()
  @IsDateString()
  start_at?: string | null;

  @IsOptional()
  @IsDateString()
  due_at?: string | null;

  @IsOptional()
  @IsEnum(TaskPriorityDto)
  priority?: TaskPriorityDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID(undefined, { each: true })
  label_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique((member: TaskMemberInputDto) => member.user_id)
  @ValidateNested({ each: true })
  @Type(() => TaskMemberInputDto)
  members?: TaskMemberInputDto[];
}

export class UpdateTaskDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50000)
  description?: string | null;

  @IsOptional()
  @IsUUID()
  column_id?: string;

  @IsOptional()
  @IsUUID()
  party_id?: string | null;

  @IsOptional()
  @IsUUID()
  category_id?: string | null;

  @IsOptional()
  @IsUUID()
  assigned_to?: string | null;

  @IsOptional()
  @IsDateString()
  start_at?: string | null;

  @IsOptional()
  @IsDateString()
  due_at?: string | null;

  @IsOptional()
  @IsEnum(TaskPriorityDto)
  priority?: TaskPriorityDto;

  @IsOptional()
  @IsInt()
  @Min(0)
  position?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID(undefined, { each: true })
  label_ids?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique((member: TaskMemberInputDto) => member.user_id)
  @ValidateNested({ each: true })
  @Type(() => TaskMemberInputDto)
  members?: TaskMemberInputDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => TaskWorkLogInputDto)
  work_log?: TaskWorkLogInputDto;
}

export class SetTaskCompletionDto {
  @IsBoolean()
  completed!: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => TaskWorkLogInputDto)
  work_log?: TaskWorkLogInputDto;
}

export class UpdateTaskBoardSettingsDto {
  @IsBoolean()
  require_work_log_on_transition!: boolean;

  @IsOptional()
  @IsBoolean()
  allow_task_timer?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8)
  task_timer_max_hours?: number;
}

export class FinishTaskTimerDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class TaskTimerKeyDto {
  @IsUUID('4')
  timer_key!: string;
}

export class FinishTaskTimerForTaskDto extends IntersectionType(TaskTimerKeyDto, FinishTaskTimerDto) {}

export class CreateTaskManualWorkLogDto extends TaskWorkLogInputDto {}

export class CreateTaskLabelDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  name?: string | null;

  @IsOptional()
  @IsString()
  @IsIn(['primary', 'success', 'info', 'warning', 'error', 'neutral', 'sky', 'teal', 'pink', 'indigo', 'lime', 'brown'])
  color?: string;
}

export class UpdateTaskLabelDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  name?: string | null;

  @IsOptional()
  @IsString()
  @IsIn(['primary', 'success', 'info', 'warning', 'error', 'neutral', 'sky', 'teal', 'pink', 'indigo', 'lime', 'brown'])
  color?: string;
}

export class CreateTaskCategoryDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @IsString()
  @IsIn(['primary', 'success', 'info', 'warning', 'error', 'neutral', 'sky', 'teal', 'pink', 'indigo', 'lime', 'brown'])
  color?: string;
}

export class CopyTaskCategoriesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CreateTaskCategoryDto)
  categories!: CreateTaskCategoryDto[];
}

export class UpdateTaskCategoryDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsString()
  @IsIn(['primary', 'success', 'info', 'warning', 'error', 'neutral', 'sky', 'teal', 'pink', 'indigo', 'lime', 'brown'])
  color?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class CreateTaskExternalShareDto {
  @IsUUID()
  recipient_company_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  user_ids!: string[];

  @IsOptional()
  @IsBoolean()
  include_subtasks?: boolean;
}

export class CreateTaskCommentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  content!: string;
}

export class UpdateTaskCommentDto extends CreateTaskCommentDto {}

export const TASK_COMMENT_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '🔥'] as const;

export class ReactToTaskCommentDto {
  @IsString()
  @IsIn([...TASK_COMMENT_REACTION_EMOJIS])
  emoji!: typeof TASK_COMMENT_REACTION_EMOJIS[number];
}

export class CreateTaskChecklistDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;
}

export class CreateTaskSubtaskDto {
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  description?: string;

  @IsOptional()
  @IsEnum(TaskPriorityDto)
  priority?: TaskPriorityDto;

  @IsOptional()
  @IsDateString()
  due_at?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(525600)
  remaining_minutes?: number;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsUUID()
  category_id?: string | null;
}

export class AttachTaskSubtasksDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  task_ids!: string[];
}

export class CreateTaskRelationDto {
  // PostgreSQL UUIDs may be valid 128-bit hex values without RFC version bits.
  @IsString()
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  related_task_id!: string;

  @IsIn(['BLOCKS', 'BLOCKED_BY', 'RELATES_TO', 'COMPLEMENTS'])
  relation_type!: 'BLOCKS' | 'BLOCKED_BY' | 'RELATES_TO' | 'COMPLEMENTS';
}

export class TaskRelationCandidatesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class TaskErpLinkCandidatesQueryDto {
  @IsIn(['SALES_QUOTE', 'SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK'])
  type!: 'SALES_QUOTE' | 'SALES_ORDER' | 'SALES_INVOICE' | 'PAYMENT' | 'CHECK';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class CreateTaskErpLinkDto {
  @IsIn(['SALES_QUOTE', 'SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK'])
  type!: 'SALES_QUOTE' | 'SALES_ORDER' | 'SALES_INVOICE' | 'PAYMENT' | 'CHECK';

  @IsUUID()
  record_id!: string;
}

export class CreateTaskChecklistItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  content!: string;
}

export class UpdateTaskChecklistItemDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  content?: string;

  @IsOptional()
  @IsBoolean()
  completed?: boolean;

  @IsOptional()
  @IsUUID()
  assigned_to?: string | null;

  @IsOptional()
  @IsDateString()
  due_at?: string | null;
}

export class CreateTaskColumnDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;
}

export class MoveTaskColumnDto {
  @IsInt()
  @Min(0)
  position!: number;
}

export class MoveAllTasksDto {
  @IsUUID()
  target_column_id!: string;
}

export class TaskColumnPreferencesDto {
  @IsOptional()
  @IsBoolean()
  is_pinned?: boolean;

  @IsOptional()
  @IsBoolean()
  is_watching?: boolean;
}

export class TaskNotificationSettingsDto {
  @IsBoolean()
  in_app_enabled!: boolean;

  @IsBoolean()
  task_changes_enabled!: boolean;
}

export class TaskBoardQueryDto {
  @IsOptional()
  @IsUUID()
  party_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  party_ids?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  member_ids?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  label_ids?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  category_ids?: string;

  @IsOptional()
  @IsIn(['ALL', 'OPEN', 'COMPLETED'])
  completion?: string;

  @IsOptional()
  @IsEnum(TaskPriorityDto)
  priority?: TaskPriorityDto;

  @IsOptional()
  @IsIn(['ALL', 'NO_DUE', 'OVERDUE', 'TODAY', 'TOMORROW'])
  due_status?: string;
}

export class TaskPartyQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;
}

export class TaskMyTasksQueryDto {
  @IsDateString()
  date!: string;
}

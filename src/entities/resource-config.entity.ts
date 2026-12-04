import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('resource_config')
export class ResourceConfig {
  @PrimaryColumn()
  key: string;

  @Column()
  value: string;

  @Column({ nullable: true })
  updated_by: string;

  @UpdateDateColumn()
  updated_at: Date;
}
